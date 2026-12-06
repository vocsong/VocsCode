//! Opt-in proof through the built reference CLI and the real Pi worker (no Electron or account).
//! Neither process attempted an outbound connection or lookup through the hooked Node network
//! APIs during the run, from probe installation (preload or Pi extension load) through exit.
//! This is not a packet-level guarantee.
#![cfg(any(windows, target_os = "linux"))]

#[path = "pi_offline/probes.rs"]
mod probes;
#[allow(dead_code)] // The shared harness also supports the fixture-worker suite.
mod support;

use std::{
    env, fs, io,
    net::TcpStream,
    path::{Path, PathBuf},
    process::Command,
};

use probes::Probes;
use serde_json::{Value, json};
use support::{Process, Profile, str_field, until};
use vocs_engine_store::{Credentials, MAX_PAGE_EVENTS, Store};

const OWNER: &str = "owner";
const SCRIPTED: &str = include_str!("../../../tests/fixtures/pi-scripted-provider.mjs");
const PROXIES: [&str; 3] = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"];
const CLOSED_PROXY: &str = "http://127.0.0.1:1";

struct Fixture {
    engine: Profile,
    config: PathBuf,
    probes: Probes,
}

impl Fixture {
    fn new() -> Self {
        let node = required_path("VOCS_ENGINE_NODE", Path::is_file);
        let worker = required_path("VOCS_ENGINE_WORKER", Path::is_file);
        let resources = required_path("VOCS_ENGINE_RESOURCES", Path::is_dir);
        let sdk = required_path("VOCS_CODE_PI_SDK_PACKAGE_DIR", Path::is_dir);
        let engine = Profile::init();
        let root = &engine.temp.0;
        let profile = root.join("pi-profile");
        let extensions = profile.join("extensions");
        fs::create_dir_all(&extensions).unwrap();
        fs::write(extensions.join("scripted.js"), SCRIPTED).unwrap();
        fs::write(
            profile.join("settings.json"),
            json!({
                "compaction": {"enabled": false}, "retry": {"enabled": false}
            })
            .to_string(),
        )
        .unwrap();
        let probes = Probes::prepare(root, &extensions);
        let mut worker_env = json!({
            "PATH": env::var("PATH").expect("test needs PATH"),
            "TMPDIR": "{session_state}", "TMP": "{session_state}", "TEMP": "{session_state}",
            "PI_OFFLINE": "1", "PI_TELEMETRY": "0"
        });
        if cfg!(windows) {
            worker_env["SystemRoot"] =
                json!(env::var("SystemRoot").expect("test needs SystemRoot"));
        }
        let config = root.join("pi-config.json");
        fs::write(&config, json!({
            "worker": {"program": node, "args": [json!("--require"), json!(probes.preload), json!(worker)], "env": worker_env},
            "harness": {"id": "pi", "runtime": "sdk", "model": {"provider": "vocs-offline", "model": "scripted"}, "sdk": sdk, "profile": profile},
            "resources": resources
        }).to_string()).unwrap();
        Self {
            engine,
            config,
            probes,
        }
    }

    fn verify_launch_environment(&self, id: &str) {
        let [node, pi] = self.probes.markers();
        for names in [&node["names"], &pi["names"]] {
            let names = names.as_array().unwrap();
            assert!(names.iter().any(|name| name == "PI_OFFLINE"));
            let leaked: Vec<_> = names
                .iter()
                .filter_map(Value::as_str)
                .filter(|name| PROXIES.iter().any(|proxy| name.eq_ignore_ascii_case(proxy)))
                .collect();
            assert!(
                leaked.is_empty(),
                "inherited proxy names reached the worker: {leaked:?}"
            );
        }
        assert_eq!(node["PI_OFFLINE"], "1");
        assert_eq!(node["PI_TELEMETRY"], "0");
        let state = self.engine.state().join("workers").join(id);
        for name in ["TMP", "TEMP", "TMPDIR"] {
            assert_eq!(
                node[name],
                json!(state),
                "{name} must point into the Session's own state"
            );
        }
    }
}

fn required_path(name: &str, exists: impl FnOnce(&Path) -> bool) -> PathBuf {
    let path = PathBuf::from(
        env::var_os(name)
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| {
                panic!(
                    "Set {name} to the absolute path; run through node scripts/engine-check.mjs pi"
                )
            }),
    );
    assert!(
        path.is_absolute() && exists(&path),
        "{name} must be an existing absolute path: {}",
        path.display()
    );
    path
}

fn create_job(p: &Profile) -> String {
    let id = p.create("job", Some(&p.workspace()));
    assert_eq!(p.acquire(OWNER, &id, "control")["outcome"], "accepted");
    id
}

fn submit(p: &Profile, id: &str, text: &str) {
    let s = p.snapshot(OWNER, id);
    let receipt = p.rpc(
        OWNER,
        &[
            "turn",
            "submit",
            "--session-id",
            id,
            "--intent-id",
            "turn",
            "--generation",
            &s["controller_generation"].to_string(),
            "--revision",
            &s["revision"].to_string(),
            "--text",
            text,
        ],
    );
    assert_eq!(receipt["outcome"], "accepted");
}

fn completed(p: &Profile, id: &str) -> Value {
    let s = p.wait_for(id, "Pi attempt outcome", |s| {
        !s["attempt"]["outcome"].is_null()
    });
    assert_eq!(s["attempt"]["outcome"], json!({"kind": "completed"}), "{s}");
    s
}

fn stop_worker(p: &Profile, id: &str, finished: &Value) {
    assert_eq!(finished["writer"]["kind"], "live");
    let writer = &finished["writer"]["writer"];
    let receipt = p.rpc(
        OWNER,
        &[
            "session",
            "stop-worker",
            "--session-id",
            id,
            "--writer",
            &writer.to_string(),
            "--generation",
            &finished["controller_generation"].to_string(),
            "--intent-id",
            "stop-worker",
        ],
    );
    assert_eq!(receipt["outcome"], "accepted");
    let stopped = p.wait_for(id, "Pi worker cleanup", |s| s["writer"]["kind"] != "live");
    assert_eq!(stopped["writer"]["kind"], "absent", "{stopped}");
    assert_eq!(stopped["attempt"], finished["attempt"]);
    let events = p.events(id, finished["seq"].as_u64().unwrap());
    let [requested, proof] = events.as_slice() else {
        panic!("expected stop and proof: {events:?}")
    };
    assert_eq!(requested["kind"], "writer.stop_requested");
    assert_eq!(proof["kind"], "writer.stopped");
    assert_eq!(proof["data"]["writer"], *writer);
    assert_eq!(proof["data"]["proven"], true);
}

fn timeline(events: &[Value]) -> Vec<&str> {
    events
        .iter()
        .filter_map(|line| {
            let data = &line["data"];
            match str_field(line, "kind") {
                "attempt.phase" => data["phase"].as_str(),
                kind @ ("approval.requested" | "approval.decided" | "attempt.finished") => {
                    Some(kind)
                }
                "transcript" => {
                    let event = &data["event"];
                    let item = &event["item"];
                    match event["type"].as_str() {
                        Some("status") if event["status"] == "idle" => Some("idle"),
                        Some("item.upsert")
                            if item["kind"] == "tool"
                                && matches!(
                                    item["id"].as_str(),
                                    Some("write-note" | "read-source")
                                ) =>
                        {
                            match item["status"].as_str() {
                                Some("running") => Some("tool running"),
                                Some("done") => Some("tool done"),
                                Some("declined") => Some("tool declined"),
                                _ => panic!("unexpected tool transcript status: {item}"),
                            }
                        }
                        Some("item.upsert")
                            if item["kind"] == "assistant"
                                && item["streaming"] != true
                                && item["text"] == "COMPAT_OK" =>
                        {
                            Some("COMPAT_OK")
                        }
                        Some("item.upsert")
                            if item["kind"] == "turn" && item["status"] == "completed" =>
                        {
                            Some("turn completed")
                        }
                        _ => None,
                    }
                }
                _ => None,
            }
        })
        .collect()
}

fn check_finished_event(events: &[Value], finished: &Value) {
    let outcomes: Vec<_> = events
        .iter()
        .filter(|line| line["kind"] == "attempt.finished")
        .collect();
    let [end] = outcomes.as_slice() else {
        panic!("expected one attempt.finished: {outcomes:?}")
    };
    assert_eq!(end["data"]["attempt_id"], finished["attempt"]["attempt_id"]);
    assert_eq!(end["data"]["outcome"], "completed");
}

#[test]
#[ignore = "needs Node 22 and Pi SDK 1.8.0; run through scripts/engine-check.mjs pi"]
fn eng02_offline_turn_finishes_and_stops_the_worker() {
    // Re-exec the test (not the worker) with poisoned ambient env, without mutating
    // the test harness's global environment while other test threads are running.
    if !PROXIES
        .iter()
        .all(|name| env::var(name).as_deref() == Ok(CLOSED_PROXY))
    {
        let name = stringify!(eng02_offline_turn_finishes_and_stops_the_worker);
        let child = Command::new(env::current_exe().unwrap())
            .args(["--ignored", "--exact", name])
            .envs(PROXIES.map(|key| (key, CLOSED_PROXY)))
            .output()
            .expect("run ENG-02 with test-process proxy overrides");
        let stdout = String::from_utf8_lossy(&child.stdout);
        assert!(
            child.status.success() && stdout.contains("1 passed; 0 failed"),
            "ENG-02 proxy test subprocess: {}\n{stdout}\n{}",
            child.status,
            String::from_utf8_lossy(&child.stderr)
        );
        return;
    }
    assert!(SCRIPTED.contains("baseUrl: 'http://127.0.0.1:1/never-used'"));
    assert_eq!(
        TcpStream::connect("127.0.0.1:1")
            .expect_err("fixture provider and proxy port must be closed")
            .kind(),
        io::ErrorKind::ConnectionRefused
    );
    let fixture = Fixture::new();
    let p = &fixture.engine;
    let server = p.serve(&fixture.config);
    let id = create_job(p);
    fs::write(
        Path::new(&p.workspace()).join("source.txt"),
        "Offline read fixture\n",
    )
    .unwrap();
    let script = json!({"calls": [{"id": "read-source", "name": "read", "arguments": {"path": "source.txt"}}]});
    submit(p, &id, &script.to_string());
    let finished = completed(p, &id);
    fixture.verify_launch_environment(&id);
    let events = p.events(&id, 0);
    assert_eq!(
        timeline(&events),
        [
            "starting",
            "idle",
            "running",
            "tool running",
            "tool running",
            "tool done",
            "COMPAT_OK",
            "turn completed",
            "idle",
            "attempt.finished"
        ]
    );
    let read = events
        .iter()
        .map(|line| &line["data"]["event"]["item"])
        .find(|item| item["id"] == "read-source" && item["status"] == "done")
        .unwrap();
    assert_eq!(read["name"], "read");
    assert!(str_field(read, "output").contains("Offline read fixture"));
    check_finished_event(&events, &finished);
    let children = fixture.probes.live_processes();
    stop_worker(p, &id, &finished);
    children.assert_gone("session stop-worker");
    server.stop();
    children.assert_gone("engine stop");
    fixture.probes.assert_no_outbound();
}

fn follow(p: &Profile, id: &str, after: u64) -> Process {
    p.spawn(
        Some(OWNER),
        &[
            "session",
            "events",
            "--session-id",
            id,
            "--follow",
            "--after-seq",
            &after.to_string(),
        ],
    )
}

fn received(follower: &Process) -> Vec<Value> {
    // `--follow` is still writing: don't decode an unfinished line (or UTF-8 code point).
    follower
        .stdout_bytes()
        .split_inclusive(|b| *b == b'\n')
        .filter(|line| line.ends_with(b"\n"))
        .map(|line| serde_json::from_slice(line).expect("one JSON event per line"))
        .collect()
}

fn assert_missing(file: &Path) {
    assert_eq!(
        fs::symlink_metadata(file)
            .expect_err("the write must not have run")
            .kind(),
        io::ErrorKind::NotFound
    );
}

fn held_write(decision: &str) {
    const CONTENT: &str = "Written by the offline Pi through the engine\n";
    let fixture = Fixture::new();
    let p = &fixture.engine;
    let file = Path::new(&p.workspace()).join("notes.txt");
    let server = p.serve(&fixture.config);
    let id = create_job(p);
    let mut follower = follow(p, &id, 0);
    let script = json!({"calls": [{"id": "write-note", "name": "write", "arguments": {
        "path": "notes.txt", "content": CONTENT
    }}]});
    submit(p, &id, &script.to_string());
    let prefix = until("the follower sees a held Pi write", || {
        follower.assert_running();
        let events = received(&follower);
        for line in &events {
            assert!(
                !matches!(
                    line["kind"].as_str(),
                    Some("attempt.finished" | "attempt.unknown")
                ),
                "the turn ended before the decision: {line}"
            );
        }
        events
            .iter()
            .any(|e| e["kind"] == "approval.requested")
            .then_some(events)
    });
    let opened = &prefix
        .iter()
        .find(|line| line["kind"] == "approval.requested")
        .unwrap()["data"];
    let approval = str_field(opened, "approval_id");
    let attempt = str_field(opened, "attempt_id");
    assert_eq!(opened["request"]["kind"], "file_change");
    assert_eq!(opened["request"]["toolName"], "write");
    assert_eq!(opened["request"]["toolItemId"], "write-note");
    let cursor = prefix.last().unwrap()["seq"].as_u64().unwrap();
    assert_missing(&file);
    follower.assert_running();
    follower.kill();

    let pending = p.snapshot(OWNER, &id);
    assert_eq!(pending["writer"]["kind"], "live");
    assert_eq!(pending["attempt"]["phase"], "awaiting_approval");
    assert_eq!(pending["attempt"]["attempt_id"], attempt);
    assert_eq!(
        pending["attempt"]["pending_approval"]["approval_id"],
        approval
    );
    assert!(pending["attempt"]["outcome"].is_null());
    assert_missing(&file);
    let mut reconnect = follow(p, &id, cursor);
    let receipt = p.rpc(
        OWNER,
        &[
            "approval",
            "decide",
            "--session-id",
            &id,
            "--attempt-id",
            attempt,
            "--approval-id",
            approval,
            "--decision",
            decision,
            "--intent-id",
            "decide",
        ],
    );
    assert_eq!(receipt["outcome"], "accepted");
    let finished = completed(p, &id);
    assert!(finished["attempt"]["pending_approval"].is_null());
    if decision == "allow_once" {
        assert_eq!(fs::read_to_string(&file).unwrap(), CONTENT);
    } else {
        assert_missing(&file);
    }
    // Put a later event in the reconnected stream without stopping the live worker.
    // This case exercises top-level stop with a live writer, unlike ENG-02.
    assert_eq!(
        p.rpc(
            OWNER,
            &[
                "control",
                "release",
                "--session-id",
                &id,
                "--generation",
                &finished["controller_generation"].to_string(),
                "--revision",
                &finished["revision"].to_string(),
                "--intent-id",
                "release",
            ]
        )["outcome"],
        "accepted"
    );
    let after_release = finished["seq"].as_u64().unwrap() + 1;
    until(
        "the new follower sees the control release after completion",
        || {
            reconnect.assert_running();
            received(&reconnect)
                .iter()
                .any(|e| e["seq"] == after_release && e["kind"] == "control.changed")
                .then_some(())
        },
    );
    reconnect.kill();
    let tail = received(&reconnect);
    assert_eq!(tail[0]["seq"], cursor + 1);
    let joined: Vec<_> = prefix.iter().chain(&tail).cloned().collect();
    assert_eq!(joined, p.events(&id, 0));
    for (i, line) in joined.iter().enumerate() {
        assert_eq!(line["seq"], i + 1, "duplicate or missing event");
        assert_eq!(line["session_id"], id);
    }
    let mut expected = vec![
        "starting",
        "idle",
        "running",
        "tool running",
        "approval.requested",
        "approval.decided",
    ];
    if decision == "allow_once" {
        expected.extend(["tool running", "tool done"]);
    } else {
        expected.push("tool declined");
    }
    expected.extend(["COMPAT_OK", "turn completed", "idle", "attempt.finished"]);
    assert_eq!(timeline(&joined), expected);
    check_finished_event(&joined, &finished);
    assert_eq!(
        joined
            .iter()
            .find(|e| e["kind"] == "approval.decided")
            .unwrap()["data"],
        json!({
            "attempt_id": attempt, "approval_id": approval, "decision": decision,
        })
    );
    assert_eq!(p.snapshot(OWNER, &id)["writer"]["kind"], "live");
    let children = fixture.probes.live_processes();
    server.stop();
    children.assert_gone("engine stop");
    fixture.probes.assert_no_outbound();
    // Kernel containment can remove the processes even if serve forgot orderly shutdown.
    let store = Store::open(
        p.state().join("engine.sqlite3"),
        Default::default(),
        &mut || 1,
    )
    .unwrap();
    let auth = Credentials {
        client: &OWNER.into(),
        token: &p.token(OWNER),
    };
    let tail = store
        .events(
            auth,
            &id.into(),
            after_release,
            MAX_PAGE_EVENTS,
            "shutdown-proof",
        )
        .unwrap()
        .events;
    let [proof] = tail.as_slice() else {
        panic!("engine stop did not record writer cleanup: {tail:?}")
    };
    assert_eq!(proof.kind, "writer.stopped");
    assert_eq!(
        proof.data["proven"], true,
        "engine stop did not record proven writer cleanup"
    );
    assert_eq!(proof.data["writer"], finished["writer"]["writer"]);
}

#[test]
#[ignore = "needs Node 22 and Pi SDK 1.8.0; run through scripts/engine-check.mjs pi"]
fn eng03_allow_once_valid_after_client_disconnect() {
    held_write("allow_once");
}

#[test]
#[ignore = "needs Node 22 and Pi SDK 1.8.0; run through scripts/engine-check.mjs pi"]
fn eng03_deny_valid_after_client_disconnect() {
    held_write("deny");
}
