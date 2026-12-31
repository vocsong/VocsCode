#![cfg(any(windows, target_os = "linux"))]

mod chat_binding;
mod review;
mod support;

use serde_json::{Value, json};
use std::{env, fs, path::PathBuf};
use support::{Profile, profile_parent, str_field, submit_args, until};

const OWNER: &str = "owner";
const COMPLETED: &str = r#"{"turns":[{"events":[]}]}"#;
const START_OF_TURN: &[&str] = &[
    "session.created",
    "control.changed",
    "turn.admitted",
    "writer.started",
    "attempt.phase",
    "attempt.phase",
    "transcript",
];

#[test]
fn redirected_chat_refuses_before_starting_a_worker() {
    let p = Profile::init();
    let cfg = p.config(COMPLETED);
    let mut child = p.spawn(
        Some(OWNER),
        &[
            "chat",
            "--config",
            cfg.to_str().unwrap(),
            "--workspace",
            &p.workspace(),
        ],
    );
    assert_eq!(child.wait().code(), Some(2));
    assert!(
        child
            .stderr()
            .contains("chat requires an interactive terminal")
    );
    assert!(p.starts().is_empty());
}

#[test]
fn init_issues_a_credential_once() {
    let p = Profile::init();
    assert!(!p.token(OWNER).is_empty());
    let repeat = p.invoke(None, &["init"], 2);
    assert_eq!(repeat["outcome"], "error");
    p.assert_redacted(&repeat.to_string());
}

#[test]
fn lifecycle_locks_owner_commands_and_doctor_redacts_the_profile() {
    let profile =
        PathBuf::from(env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).unwrap());
    let parent = if cfg!(windows) {
        profile_parent()
    } else {
        profile.clone()
    };
    assert!(parent.starts_with(&profile));
    let p = Profile::under(parent);
    let cfg = p.config(COMPLETED);
    let mut server = p.serve(&cfg);
    let info = p.rpc(OWNER, &["info"]);
    assert_eq!(info["v"], 1);
    assert_eq!(info["target"]["os"], env::consts::OS);
    assert_eq!(info["target"]["arch"], env::consts::ARCH);
    assert_eq!(info["transport"], "file_mailbox");
    let doctor = p.rpc(OWNER, &["doctor"]);
    let checks = doctor["checks"].as_array().unwrap();
    let names = checks
        .iter()
        .map(|v| str_field(v, "name"))
        .collect::<Vec<_>>();
    assert_eq!(
        names,
        [
            "state_directory",
            "store",
            "worker_program",
            "containment",
            "harness"
        ]
    );
    assert!(checks[..3].iter().all(|c| c["status"] == "ready"));
    assert_eq!(checks[4]["status"], "unknown");
    let stdout = doctor.to_string().to_lowercase();
    for part in [profile.file_name().unwrap(), p.temp.0.file_name().unwrap()] {
        assert!(
            !stdout.contains(&part.to_string_lossy().to_lowercase()),
            "doctor exposed part of the profile path"
        );
    }
    p.assert_redacted(&stdout);
    for args in [
        vec!["serve", "--config", cfg.to_str().unwrap()],
        vec!["init"],
        vec![
            "grant",
            "create",
            "--client-id",
            "viewer",
            "--view",
            "--bot",
        ],
    ] {
        let mut second = p.spawn(None, &args);
        assert_eq!(second.wait().code(), Some(3));
        assert!(second.stderr().contains("engine is running"));
        p.assert_redacted(&second.stderr());
        assert_eq!(
            serde_json::from_str::<Value>(&second.stdout()).unwrap()["outcome"],
            "error"
        );
    }
    let id = p.create("bot", None);
    p.acquire(OWNER, &id, "control");
    p.submit(&id, "turn");
    p.wait_for(&id, "completed turn", |s| {
        s["attempt"]["outcome"]["kind"] == "completed"
    });
    assert_eq!(p.rpc(OWNER, &["doctor"])["checks"][3]["status"], "ready");
    let [pid] = p.starts().try_into().expect("one worker");
    assert!(!p.worker_gone(pid));
    server.process.assert_running();
    server.stop();
    let result = p.invoke(Some(OWNER), &["info", "--timeout-ms", "100"], 3);
    assert_eq!(result["exit_code"], 3);
}

#[test]
fn config_rejects_unknown_fields() {
    let p = Profile::init();
    let cfg = p.config(COMPLETED);
    let json: Value = serde_json::from_slice(&fs::read(&cfg).unwrap()).unwrap();
    for (path, name) in [
        (None, "unknown-root"),
        (Some("worker"), "unknown-worker"),
        (Some("harness"), "unknown-harness"),
        (Some("limits"), "unknown-limit"),
    ] {
        let mut bad = json.clone();
        if let Some(path) = path {
            bad[path][name] = Value::Bool(true);
        } else {
            bad[name] = Value::Bool(true);
        }
        fs::write(&cfg, bad.to_string()).unwrap();
        p.invoke(None, &["serve", "--config", cfg.to_str().unwrap()], 2);
    }
    assert!(p.starts().is_empty());
}

fn readiness_config(p: &Profile, script: &str) -> PathBuf {
    let cfg = p.config(script);
    let mut config: Value = serde_json::from_slice(&fs::read(&cfg).unwrap()).unwrap();
    config["readiness"] = json!([
        {"route":"antigravity", "binary":null},
        {"route":"claude-code", "binary":p.temp.0.join("not-a-real-provider")},
    ]);
    config["worker"]["env"] = json!({
        "VOCS_FIXTURE_PROBE_STATE": "{session_state}",
        "VOCS_FIXTURE_SAMPLE": "fake-secret-fixture-detail"
    });
    fs::write(&cfg, config.to_string()).unwrap();
    cfg
}

/// Ask the engine in this process. Starting a CLI per request is slow on a loaded machine, and the
/// engine ends a hanging probe after 22 s (`probe-budget.json`).
fn ask(p: &Profile, who: &str, mut request: Value) -> Value {
    use vocs_engine_transport::{ClientTransport, FileMailbox, PrivateDir};
    request["v"] = json!(1);
    request["request_id"] = json!("in-process");
    let frame = vocs_engine_transport::Frame {
        grant: p.token(who),
        request: serde_json::value::to_raw_value(&request).unwrap(),
    };
    let mailbox = FileMailbox::open(PrivateDir::open(&p.state()).unwrap()).unwrap();
    let reply = mailbox
        .send(
            &frame,
            Some("in-process"),
            // Below the probe's 22 s, so an engine that waits for the probe fails here.
            std::time::Duration::from_secs(15),
        )
        .expect("a bound on mailbox response time, not on the provider probe");
    serde_json::to_value(reply).unwrap()
}

fn doctor_snapshot(p: &Profile, who: &str) -> Value {
    ask(
        p,
        who,
        json!({"op":"runner.doctor", "target":"local", "harness":"pi", "auth_route":"offline"}),
    )
}

#[test]
fn doctor_does_not_block_a_streaming_turn_and_stop_cancels_the_probe_tree() {
    let p = Profile::init();
    let cfg = readiness_config(&p, "doctor-timeout");
    let setup = p.serve(&cfg);
    let id = p.create("doctor-overlap", None);
    setup.stop();
    p.issue("viewer", &id, &["--view"]);
    let lock = p.temp.0.join("fake-cli.lock");
    let gate = p.temp.0.join("stream-gate");
    let mut config: Value = serde_json::from_slice(&fs::read(&cfg).unwrap()).unwrap();
    config["worker"]["env"]["VOCS_FIXTURE_CLI_LOCK"] = json!(lock);
    config["worker"]["env"]["VOCS_FIXTURE_STREAM_GATE"] = json!(gate);
    fs::write(&cfg, config.to_string()).unwrap();

    let server = p.serve(&cfg);
    p.acquire(OWNER, &id, "activate");
    p.submit(&id, "active-turn");
    let before = p.wait_for(&id, "turn running before doctor", |s| {
        s["attempt"]["phase"] == "running"
    });
    let seq = before["seq"].as_u64().unwrap();
    let first = doctor_snapshot(&p, "viewer");
    assert_eq!(
        first["readiness"],
        json!({"state":"running", "checked_ms":null})
    );
    assert_eq!(
        first["checks"][5]["detail"],
        "Readiness check started; run doctor again in a few seconds."
    );
    until("hanging fixture CLI has locked its file", || {
        lock.with_extension("ready").is_file().then_some(())
    });
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(lock)
        .unwrap();
    assert!(matches!(file.try_lock(), Err(fs::TryLockError::WouldBlock)));

    fs::write(gate, b"release more than a supervisor queue of events").unwrap();
    assert_eq!(
        ask(&p, OWNER, json!({"op":"engine.info"}))["outcome"],
        "info"
    );
    until("streaming turn completes during probe", || {
        let reply = ask(&p, OWNER, json!({"op":"session.get", "session_id":id}));
        (reply["snapshot"]["attempt"]["outcome"]["kind"] == "completed").then_some(())
    });
    let tail = ask(
        &p,
        OWNER,
        json!({"op":"session.events", "session_id":id, "after_seq":seq}),
    );
    assert_eq!(
        tail["events"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|e| e["kind"] == "transcript"
                && e["data"]["event"]["message"]
                    .as_str()
                    .is_some_and(|m| m.starts_with("fixture overlap ")))
            .count(),
        8
    );
    for who in ["viewer", OWNER, "viewer"] {
        assert_eq!(doctor_snapshot(&p, who)["readiness"], first["readiness"]);
    }
    // The replies are immediate; give any incorrectly scheduled worker time to reach
    // the launch log, while the fake CLI is still deliberately holding its lock.
    let observe_until = std::time::Instant::now() + std::time::Duration::from_secs(1);
    while std::time::Instant::now() < observe_until {
        assert_eq!(
            p.starts().len(),
            2,
            "one Session worker and one probe worker"
        );
        std::thread::sleep(std::time::Duration::from_millis(25));
    }
    assert!(
        matches!(file.try_lock(), Err(fs::TryLockError::WouldBlock)),
        "fake CLI is still hanging"
    );
    server.stop();
    assert_eq!(
        p.starts().len(),
        2,
        "no second probe during the refresh or shutdown"
    );
    assert!(
        file.try_lock().is_ok(),
        "stopping the engine didn't end the probe's CLI"
    );
}

#[test]
fn viewer_doctor_reuses_a_completed_probe_and_cli_does_not_print_it_as_new() {
    let p = Profile::init();
    let cfg = readiness_config(&p, "doctor");
    let setup = p.serve(&cfg);
    let id = p.create("doctor-cache", None);
    setup.stop();
    p.issue("viewer", &id, &["--view"]);
    let server = p.serve(&cfg);

    // The CLI's first call waits past `running`, even under a viewer-only grant.
    let first = p.rpc("viewer", &["doctor"]);
    assert_eq!(first["readiness"]["state"], "fresh");
    assert!(first["readiness"]["checked_ms"].is_u64());
    for _ in 0..4 {
        let latest = doctor_snapshot(&p, "viewer");
        assert_eq!(latest["readiness"], first["readiness"]);
        assert_eq!(latest["checks"], first["checks"]);
    }
    let timeout = p.invoke(Some("viewer"), &["doctor", "--timeout-ms", "400"], 3);
    assert_eq!(timeout["outcome"], "error");
    assert_eq!(timeout["exit_code"], 3);
    assert_eq!(
        p.starts().len(),
        1,
        "only one probe in the freshness window"
    );
    server.stop();
}

#[test]
fn doctor_adds_sanitized_checks_in_config_order_without_writing_the_store() {
    let p = Profile::init();
    let cfg = readiness_config(&p, "doctor");
    let server = p.serve(&cfg);
    let id = p.create("existing-bot", None);
    let events = p.events(&id, 0);
    assert_eq!(events.len(), 1);
    let snapshot = p.snapshot(OWNER, &id);
    let db_path = p.state().join("engine.sqlite3");
    let store_before = (
        fs::read(&db_path).unwrap(),
        fs::metadata(&db_path).unwrap().modified().unwrap(),
    );

    let doctor = p.rpc(OWNER, &["doctor"]);
    let checks = doctor["checks"].as_array().unwrap();
    assert_eq!(
        checks
            .iter()
            .map(|v| str_field(v, "name"))
            .collect::<Vec<_>>(),
        [
            "state_directory",
            "store",
            "worker_program",
            "containment",
            "harness",
            "route.antigravity",
            "route.claude-code",
        ]
    );
    assert_eq!(
        checks[5],
        json!({"name":"route.antigravity", "status":"sign_in_needed", "detail":null})
    );
    assert_eq!(
        checks[6],
        json!({"name":"route.claude-code", "status":"route_mismatch", "detail":"Fixture CLI reports a different route.", "auth":"api_key", "version":"CLI build (preview)"})
    );
    let wire = doctor.to_string().to_lowercase();
    for sensitive in [
        p.temp.0.file_name().unwrap().to_str().unwrap(),
        "fixture@example.invalid",
        "private-account",
        "fake-secret-fixture-detail",
    ] {
        assert!(
            !wire.contains(&sensitive.to_lowercase()),
            "unsafe doctor detail"
        );
    }
    p.assert_redacted(&wire);
    assert_eq!(p.snapshot(OWNER, &id), snapshot);
    assert_eq!(p.events(&id, 0), events);
    assert_eq!(
        (
            fs::read(&db_path).unwrap(),
            fs::metadata(&db_path).unwrap().modified().unwrap()
        ),
        store_before
    );
    assert_eq!(fs::read_dir(p.state().join("workers")).unwrap().count(), 0);
    assert!(!fs::read_dir(p.state()).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("probe-")
    }));
    let [pid] = p
        .starts()
        .try_into()
        .expect("exactly the fixture probe worker");
    assert!(p.worker_gone(pid));
    server.stop();
}

#[test]
fn doctor_reports_all_routes_unknown_after_a_probe_failure() {
    for (scenario, program, reason) in [
        ("missing", "missing", "Readiness worker program is missing."),
        (
            "doctor-extra",
            "ready",
            "Readiness worker protocol violation.",
        ),
        (
            "doctor-swapped",
            "ready",
            "Readiness worker protocol violation.",
        ),
    ] {
        let p = Profile::init();
        let server = p.serve(&readiness_config(&p, scenario));
        let doctor = p.rpc(OWNER, &["doctor"]);
        let checks = doctor["checks"].as_array().unwrap();
        assert_eq!(
            checks[..5]
                .iter()
                .map(|v| str_field(v, "status"))
                .collect::<Vec<_>>(),
            ["ready", "ready", program, "unknown", "unknown"]
        );
        assert_eq!(
            &checks[5..],
            &[
                json!({"name":"route.antigravity", "status":"unknown", "detail":reason}),
                json!({"name":"route.claude-code", "status":"unknown", "detail":reason}),
            ]
        );
        server.stop();
    }
}

#[test]
fn readiness_config_rejects_unknown_routes_keys_and_nonabsolute_paths() {
    let p = Profile::init();
    let cfg = readiness_config(&p, "doctor");
    let config: Value = serde_json::from_slice(&fs::read(&cfg).unwrap()).unwrap();
    let route = json!({"route":"claude-code", "binary":null});
    for invalid in [
        json!([{"route":"pi", "binary":null}]),
        json!([{"route":"claude-code", "binary":null, "key":"not allowed"}]),
        json!([{"route":"claude-code", "binary":"relative"}]),
        json!([{"route":"claude-code"}]),
        json!(vec![route; 9]),
    ] {
        let mut config = config.clone();
        config["readiness"] = invalid;
        fs::write(&cfg, config.to_string()).unwrap();
        p.invoke(None, &["serve", "--config", cfg.to_str().unwrap()], 2);
    }
    assert!(p.starts().is_empty());
}

fn approval_disconnect(decision: &str) {
    let p = Profile::init();
    let script = json!({"turns":[{"events":[],"decision":decision}]}).to_string();
    let server = p.serve(&p.config(&script));
    let id = p.create("job", Some(&p.workspace()));
    p.acquire(OWNER, &id, "control");
    let mut follower = p.spawn(
        Some(OWNER),
        &["session", "events", "--session-id", &id, "--follow"],
    );
    let accepted = p.submit(&id, "turn");
    assert_eq!(accepted["outcome"], "accepted");
    assert!(accepted.get("attempt").is_none());
    let line = until("approval seen by follower", || {
        follower.assert_running();
        follower
            .stdout()
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok())
            .find(|v| v["kind"] == "approval.requested")
    });
    follower.kill();
    let [pid] = p.starts().try_into().expect("one worker");
    assert!(!p.worker_gone(pid));
    let seq = line["seq"].as_u64().unwrap();
    let approval = str_field(&line["data"], "approval_id");
    assert!(!line.to_string().contains("fixture-approval"));
    let after = p.snapshot(OWNER, &id);
    assert_eq!(
        after["attempt"]["pending_approval"]["approval_id"],
        approval
    );
    assert_eq!(
        after["seq"], seq,
        "no decision evidence before the client reconnects"
    );
    let attempt = str_field(&after["attempt"], "attempt_id");
    let decide = |request, approval_id, attempt_id| {
        [
            "approval",
            "decide",
            "--session-id",
            &id,
            "--intent-id",
            request,
            "--approval-id",
            approval_id,
            "--attempt-id",
            attempt_id,
            "--decision",
            decision,
        ]
    };
    p.rejects(
        OWNER,
        &decide("stale", approval, "stale-attempt"),
        "INVALID_APPROVAL",
    );
    assert!(p.events(&id, seq).is_empty());
    let mut reconnect = p.spawn(
        Some(OWNER),
        &[
            "session",
            "events",
            "--session-id",
            &id,
            "--follow",
            "--after-seq",
            &seq.to_string(),
        ],
    );
    let receipt = p.rpc(OWNER, &decide("decision", approval, attempt));
    assert_eq!(receipt["outcome"], "accepted");
    let tail: Vec<Value> = until("decision and outcome seen after reconnect", || {
        reconnect.assert_running();
        let lines: Vec<Value> = reconnect
            .stdout()
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect();
        lines
            .iter()
            .any(|e| e["kind"] == "attempt.finished")
            .then_some(lines)
    });
    assert_eq!(
        tail.iter()
            .map(|e| str_field(e, "kind"))
            .collect::<Vec<_>>(),
        ["approval.decided", "transcript", "attempt.finished"]
    );
    assert_eq!(
        tail.iter()
            .map(|e| e["seq"].as_u64().unwrap())
            .collect::<Vec<_>>(),
        [seq + 1, seq + 2, seq + 3]
    );
    assert_eq!(tail[1]["data"]["event"]["message"], decision);
    assert_eq!(tail[2]["data"]["outcome"], "completed");
    p.rejects(
        OWNER,
        &decide("second-decision", approval, attempt),
        "INVALID_APPROVAL",
    );
    assert_eq!(p.events(&id, seq), tail);
    let mut before = START_OF_TURN.to_vec();
    before.extend([
        "approval.requested",
        "approval.decided",
        "transcript",
        "attempt.finished",
    ]);
    assert_eq!(
        p.events(&id, 0)
            .iter()
            .map(|v| str_field(v, "kind"))
            .collect::<Vec<_>>(),
        before
    );
    reconnect.kill();
    server.stop();
}

#[test]
fn eng03_allow_once_survives_client_death() {
    approval_disconnect("allow_once");
}
#[test]
fn eng03_deny_survives_client_death() {
    approval_disconnect("deny");
}

#[test]
fn eng04_abandoned_receipt_is_recoverable_after_takeover_and_eng12_grants_are_scoped() {
    let p = Profile::init();
    let config = p.config("normal");
    let server = p.serve(&config);
    let id = p.create("job", Some(&p.workspace()));
    let other = p.create("other", None);
    p.acquire(OWNER, &id, "control");
    server.stop();
    p.issue("b", &id, &["--view", "--control", "--approve"]);
    p.issue("viewer", &id, &["--view"]);
    let server = p.serve(&config);
    let pre = p.snapshot(OWNER, &id);
    let rev = pre["revision"].to_string();
    let generation = pre["controller_generation"].to_string();
    let reply_path = p.inject(&json!({"grant":p.token(OWNER),"request":{
        "v":1,"request_id":"uncollected","intent_id":"lost-reply","op":"turn.submit","session_id":id,
        "controller_generation":pre["controller_generation"],"expected_revision":pre["revision"],"input":{"text":"offline fixture"}
    }}));
    let pending = p.wait_for(&id, "pending approval", |s| {
        s["attempt"]["pending_approval"].is_object()
    });
    let approval = str_field(&pending["attempt"]["pending_approval"], "approval_id");
    p.acquire("b", &id, "takeover");
    let duplicate = p.rpc(OWNER, &submit_args(&id, "lost-reply", &generation, &rev));
    let abandoned: Value = serde_json::from_slice(&fs::read(&reply_path).unwrap()).unwrap();
    assert_eq!(duplicate["outcome"], "accepted");
    for name in [
        "operation_id",
        "session_id",
        "revision",
        "controller_generation",
    ] {
        assert_eq!(duplicate[name], abandoned[name]);
    }
    p.rejects(
        OWNER,
        &submit_args(&id, "new-write", &generation, &rev),
        "STALE_CONTROLLER",
    );
    assert_eq!(
        p.snapshot("b", &id)["attempt"]["pending_approval"]["approval_id"],
        approval
    );
    assert_eq!(
        p.snapshot("viewer", &id)["attempt"]["pending_approval"]["approval_id"],
        approval
    );
    for who in ["b", "viewer"] {
        p.rejects(
            who,
            &["session", "get", "--session-id", &other],
            "NOT_AUTHORIZED",
        );
        p.rejects(
            who,
            &submit_args(&other, "outside-grant", "0", "1"),
            "NOT_AUTHORIZED",
        );
    }
    p.rejects(
        "viewer",
        &[
            "approval",
            "decide",
            "--session-id",
            &id,
            "--intent-id",
            "unauthorized",
            "--approval-id",
            approval,
            "--attempt-id",
            str_field(&pending["attempt"], "attempt_id"),
            "--decision",
            "allow_once",
        ],
        "NOT_AUTHORIZED",
    );
    let receipt = p.rpc(
        "viewer",
        &[
            "operation",
            "get",
            "--operation-id",
            str_field(&duplicate, "operation_id"),
        ],
    );
    assert_eq!(receipt["receipt"]["revision"], duplicate["revision"]);
    assert!(reply_path.exists() && p.starts().len() == 1);
    assert_eq!(
        p.events(&id, 0)
            .iter()
            .filter(|e| e["kind"] == "turn.admitted")
            .count(),
        1
    );
    server.stop();
    p.invoke(
        None,
        &[
            "grant",
            "revoke",
            "--grant-file",
            p.grant("viewer").to_str().unwrap(),
            "--session-id",
            &id,
        ],
        0,
    );
    let server = p.serve(&config);
    p.rejects(
        "viewer",
        &["session", "get", "--session-id", &id],
        "NOT_AUTHORIZED",
    );
    server.stop();
}

#[test]
fn eng05_active_crash_is_unknown_and_recovery_does_not_redispatch() {
    let p = Profile::init();
    let cfg = p.config("graceful");
    let server = p.serve(&cfg);
    let id = p.create("job", Some(&p.workspace()));
    let control = p.acquire(OWNER, &id, "control");
    let rev = control["revision"].to_string();
    let generation = control["controller_generation"].to_string();
    let accepted = p.rpc(OWNER, &submit_args(&id, "turn", &generation, &rev));
    let running = p.wait_for(&id, "worker received the turn", |s| {
        s["seq"].as_u64().unwrap() >= 7
    });
    assert_eq!(running["attempt"]["phase"], "running");
    let starts = p.starts();
    assert_eq!(starts.len(), 1);
    assert!(!p.worker_gone(starts[0]));
    server.crash();
    let server = p.serve(&cfg);
    let recovered = p.snapshot(OWNER, &id);
    assert_eq!(recovered["attempt"]["outcome"]["kind"], "unknown");
    assert_eq!(recovered["writer"]["kind"], "unproven");
    let duplicate = p.rpc(OWNER, &submit_args(&id, "turn", &generation, &rev));
    assert_eq!(accepted["operation_id"], duplicate["operation_id"]);
    assert_eq!(starts, p.starts());
    let control = p.acquire(OWNER, &id, "retake");
    p.rpc(
        OWNER,
        &[
            "session",
            "reconcile",
            "--session-id",
            &id,
            "--generation",
            &control["controller_generation"].to_string(),
            "--intent-id",
            "reconcile",
            "--reason",
            "fixture exit observed",
            "--writer-stopped",
        ],
    );
    let settled = p.snapshot(OWNER, &id);
    assert_eq!(settled["attempt"]["outcome"]["kind"], "interrupted");
    assert_eq!(settled["writer"]["kind"], "absent");
    p.submit(&id, "explicit-next-turn");
    p.wait_for(&id, "new writer running", |s| {
        s["attempt"]["phase"] == "running"
    });
    assert_eq!(p.starts().len(), 2);
    server.stop();
}

#[test]
fn idle_crash_fences_the_writer_until_the_owner_reconciles() {
    let p = Profile::init();
    let cfg = p.config(COMPLETED);
    let server = p.serve(&cfg);
    let id = p.create("job", Some(&p.workspace()));
    p.acquire(OWNER, &id, "control");
    p.submit(&id, "turn");
    let complete = p.wait_for(&id, "completed turn", |s| {
        s["attempt"]["outcome"]["kind"] == "completed"
    });
    assert_eq!(complete["writer"]["kind"], "live");
    assert!(!p.worker_gone(p.starts()[0]));
    server.crash();
    let server = p.serve(&cfg);
    let recovered = p.snapshot(OWNER, &id);
    assert_eq!(recovered["writer"]["kind"], "unproven");
    assert_eq!(recovered["writer"]["writer"], complete["writer"]["writer"]);
    assert_eq!(recovered["attempt"], complete["attempt"]);
    let rev = recovered["revision"].to_string();
    let generation = recovered["controller_generation"].to_string();
    p.rejects(
        OWNER,
        &submit_args(&id, "blocked", &generation, &rev),
        "RECOVERY_REQUIRED",
    );
    p.rpc(
        OWNER,
        &[
            "session",
            "reconcile",
            "--session-id",
            &id,
            "--generation",
            &generation,
            "--intent-id",
            "settle",
            "--reason",
            "fixture exit observed",
            "--writer-stopped",
        ],
    );
    assert_eq!(p.snapshot(OWNER, &id)["writer"]["kind"], "absent");
    assert_eq!(p.starts().len(), 1);
    server.stop();
}

#[test]
fn eng07_bad_frames_receive_codes_and_a_lost_reader_does_not_block_others() {
    let p = Profile::init();
    let server = p.serve(&p.config(COMPLETED));
    let grant = p.token(OWNER);
    for (request, code) in [
        (
            json!({"v":1,"request_id":"bad","op":"wrong"}),
            "INVALID_REQUEST",
        ),
        (
            json!({"v":9,"request_id":"future","op":"engine.info"}),
            "UNSUPPORTED_PROTOCOL",
        ),
        (
            json!({"v":1,"request_id":"🦉".repeat(201),"op":"engine.info"}),
            "INVALID_REQUEST",
        ),
        (Value::Null, "INVALID_REQUEST"),
    ] {
        let path = p.inject(&json!({"grant":grant,"request":request}));
        let reply: Value = until("error envelope", || {
            fs::read(path.as_path())
                .ok()
                .map(|bytes| serde_json::from_slice(&bytes).unwrap())
        });
        assert_eq!(reply["code"], code);
        if code == "UNSUPPORTED_PROTOCOL" {
            assert_eq!(reply["request_id"], "future");
        }
    }
    let id = p.create("job", Some(&p.workspace()));
    p.rejects(
        OWNER,
        &submit_args(&id, "wrong-controller", "0", "1"),
        "STALE_CONTROLLER",
    );
    p.rejects(
        OWNER,
        &[
            "session",
            "create",
            "--kind",
            "job",
            "--workspace",
            "not-an-absolute-directory",
            "--intent-id",
            "bad-path",
        ],
        "INVALID_REQUEST",
    );
    assert_eq!(p.rpc(OWNER, &["info"])["outcome"], "info");
    server.stop();
}

#[test]
fn eng13_workspace_handoff_requires_proven_idle_worker_stop() {
    let p = Profile::init();
    let cfg = p.config(r#"{"turns":[{"events":[],"decision":"allow_once"}]}"#);
    let server = p.serve(&cfg);
    let path = p.workspace();
    p.rejects(
        OWNER,
        &[
            "session",
            "create",
            "--kind",
            "bot",
            "--workspace",
            &path,
            "--intent-id",
            "bad-bot",
        ],
        "INVALID_REQUEST",
    );
    p.rejects(
        OWNER,
        &[
            "session",
            "create",
            "--kind",
            "job",
            "--intent-id",
            "bad-job",
        ],
        "INVALID_REQUEST",
    );
    let id = p.create("job", Some(&path));
    let next = [
        "session",
        "create",
        "--kind",
        "job",
        "--workspace",
        &path,
        "--predecessor",
        &id,
        "--intent-id",
        "successor",
    ];
    p.acquire(OWNER, &id, "control");
    p.submit(&id, "turn");
    let pending = p.wait_for(&id, "approval", |s| {
        s["attempt"]["pending_approval"].is_object()
    });
    p.rejects(OWNER, &next, "WORKSPACE_BUSY");
    let attempt = str_field(&pending["attempt"], "attempt_id");
    p.rpc(
        OWNER,
        &[
            "approval",
            "decide",
            "--session-id",
            &id,
            "--attempt-id",
            attempt,
            "--approval-id",
            str_field(&pending["attempt"]["pending_approval"], "approval_id"),
            "--decision",
            "allow_once",
            "--intent-id",
            "decide",
        ],
    );
    let finished = p.wait_for(&id, "finished", |s| {
        s["attempt"]["outcome"]["kind"] == "completed"
    });
    let generation = finished["controller_generation"].to_string();
    let [pid] = p.starts().try_into().expect("one worker");
    assert!(!p.worker_gone(pid));
    p.rejects(OWNER, &next, "WORKSPACE_BUSY");
    p.rejects(
        OWNER,
        &[
            "session",
            "stop",
            "--session-id",
            &id,
            "--generation",
            &generation,
            "--attempt-id",
            attempt,
            "--intent-id",
            "old-attempt-stop",
        ],
        "INVALID_STATE",
    );
    let writer = finished["writer"]["writer"].to_string();
    let stop = [
        "session",
        "stop-worker",
        "--session-id",
        &id,
        "--generation",
        &generation,
        "--writer",
        &writer,
        "--intent-id",
        "stop-worker",
    ];
    let receipt = p.rpc(OWNER, &stop);
    let stopped = p.wait_for(&id, "writer stop proof", |s| {
        s["writer"]["kind"] == "absent"
    });
    assert_eq!(stopped["attempt"], finished["attempt"]);
    assert!(p.worker_gone(pid));
    assert_eq!(p.rpc(OWNER, &stop)["operation_id"], receipt["operation_id"]);
    let successor = p.rpc(OWNER, &next);
    let successor = str_field(&successor, "session_id");
    let view = p.snapshot(OWNER, successor);
    assert_eq!(view["predecessor"], id);
    assert!(view["attempt"].is_null());
    assert_eq!(p.snapshot(OWNER, &id)["successor"], successor);
    let events = p.events(&id, stopped["seq"].as_u64().unwrap() - 2);
    assert_eq!(events[0]["kind"], "writer.stop_requested");
    assert_eq!(events[1]["kind"], "writer.stopped");
    assert_eq!(events[1]["data"]["proven"], true);
    server.stop();
}

#[test]
fn workers_are_limited_without_blocking_other_sessions_or_inventing_stop_outcomes() {
    let p = Profile::init();
    let server = p.serve(&p.config("graceful"));
    let ids = [
        p.create("first", None),
        p.create("second", Some(&p.workspace())),
        p.create("over-limit", Some(&p.other_workspace())),
    ];
    for (i, id) in ids.iter().enumerate() {
        p.acquire(OWNER, id, &format!("control-{i}"));
        p.submit(id, &format!("turn-{i}"));
    }
    for id in &ids[..2] {
        p.wait_for(id, "independent worker received a turn", |s| {
            s["seq"] == 7 && s["attempt"]["outcome"].is_null()
        });
    }
    let rejected = p.wait_for(&ids[2], "immediate dispatch failure at capacity", |s| {
        s["attempt"]["outcome"]["kind"] == "failed"
    });
    assert_eq!(
        rejected["attempt"]["outcome"]["reason"],
        "worker limit reached"
    );
    assert_eq!(rejected["writer"]["kind"], "absent");
    assert_eq!(p.starts().len(), 2);
    let active = p.snapshot(OWNER, &ids[0]);
    let stop = [
        "session",
        "stop",
        "--session-id",
        &ids[0],
        "--intent-id",
        "stop-attempt",
        "--generation",
        "1",
        "--attempt-id",
        str_field(&active["attempt"], "attempt_id"),
    ];
    assert_eq!(p.rpc(OWNER, &stop)["outcome"], "accepted");
    let ended = p.wait_for(&ids[0], "first worker stopped", |s| {
        s["writer"]["kind"] == "absent"
    });
    assert_eq!(ended["attempt"]["outcome"]["kind"], "cancelled");
    assert_eq!(p.snapshot(OWNER, &ids[1])["attempt"]["phase"], "running");
    let kinds: Vec<_> = p
        .events(&ids[0], 7)
        .into_iter()
        .map(|e| e["kind"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        kinds,
        ["stop.requested", "attempt.finished", "writer.stopped"]
    );
    server.stop();
}

#[test]
fn expands_temp_variables_to_the_session_worker_state() {
    let p = Profile::init();
    let cfg = p.config("env");
    let mut config: Value = serde_json::from_slice(&fs::read(&cfg).unwrap()).unwrap();
    config["worker"]["env"] = json!({
        "TMP": "{session_state}", "TEMP": "{session_state}", "TMPDIR": "{session_state}",
        "VOCS_FIXTURE_SAMPLE": "prefix/{session_state}"
    });
    fs::write(&cfg, config.to_string()).unwrap();
    let server = p.serve(&cfg);
    let id = p.create("bot", None);
    p.acquire(OWNER, &id, "control");
    p.submit(&id, "turn");
    let finished = p.wait_for(&id, "environment reported", |s| {
        !s["attempt"]["outcome"].is_null()
    });
    assert_eq!(
        finished["attempt"]["outcome"]["kind"], "completed",
        "{finished}"
    );
    let events = p.events(&id, 0);
    let report = events
        .iter()
        .map(|e| &e["data"]["event"])
        .find(|e| e["type"] == "log")
        .expect("env fixture reports launch environment");
    let observed: Value = serde_json::from_str(str_field(report, "message")).unwrap();
    let state = p.state().join("workers").join(id);
    assert_eq!(
        observed["temps"],
        json!({"TMP": state, "TEMP": state, "TMPDIR": state})
    );
    assert_eq!(observed["sample"], "prefix/{session_state}");
    server.stop();
}

#[test]
fn startup_transcript_is_recorded_before_running_and_reference_stays_private() {
    let p = Profile::init();
    let script = r#"{"startup":[
        {"type":"event","event":{"type":"log","message":"startup first"}},
        {"type":"native_ref","ref":{"fixture":"startup-private"}},
        {"type":"event","event":{"type":"log","message":"startup last"}}
    ],"turns":[{"events":[]}]}"#;
    let server = p.serve(&p.config(script));
    let id = p.create("bot", None);
    p.acquire(OWNER, &id, "control");
    p.submit(&id, "turn");
    let finished = p.wait_for(&id, "fixture outcome", |s| {
        !s["attempt"]["outcome"].is_null()
    });
    assert_eq!(
        finished["attempt"]["outcome"]["kind"], "completed",
        "{finished}"
    );
    let events = p.events(&id, 0);
    assert_eq!(
        events[4..]
            .iter()
            .map(|e| str_field(e, "kind"))
            .collect::<Vec<_>>(),
        [
            "attempt.phase",
            "transcript",
            "transcript",
            "attempt.phase",
            "transcript",
            "attempt.finished"
        ],
    );
    assert_eq!(events[4]["data"]["phase"], "starting");
    assert_eq!(events[5]["data"]["event"]["message"], "startup first");
    assert_eq!(events[6]["data"]["event"]["message"], "startup last");
    for event in &events[5..7] {
        assert_eq!(
            event["data"]["attempt_id"],
            finished["attempt"]["attempt_id"]
        );
    }
    assert_eq!(events[7]["data"]["phase"], "running");
    assert!(!json!(events).to_string().contains("startup-private"));
    assert!(!finished.to_string().contains("startup-private"));
    server.stop();
    let store = vocs_engine_store::Store::open(
        p.state().join("engine.sqlite3"),
        Default::default(),
        &mut || 1,
    )
    .unwrap();
    assert_eq!(
        store.native_ref(&id.into()).unwrap().unwrap()["fixture"],
        "startup-private"
    );
}

#[test]
fn a_starting_worker_does_not_block_requests() {
    let p = Profile::init();
    let cfg = p.config("gated-ready");
    let gate = p.temp.0.join("ready-gate");
    let mut config: Value = serde_json::from_slice(&fs::read(&cfg).unwrap()).unwrap();
    config["worker"]["env"]["VOCS_FIXTURE_STREAM_GATE"] = json!(gate);
    fs::write(&cfg, config.to_string()).unwrap();
    let server = p.serve(&cfg);
    let id = p.create("bot", None);
    p.acquire(OWNER, &id, "control");
    p.submit(&id, "turn");
    // The worker can't become ready until the gate opens, and the gate opens only after these
    // replies. An engine that waited for the worker would never answer them in time.
    assert_eq!(p.snapshot(OWNER, &id)["attempt"]["phase"], "starting");
    assert_eq!(p.rpc(OWNER, &["doctor"])["outcome"], "doctor");
    assert_eq!(p.snapshot(OWNER, &id)["attempt"]["phase"], "starting");
    fs::write(gate, []).unwrap();
    p.wait_for(&id, "worker ready after the gate opened", |s| {
        s["attempt"]["phase"] == "running"
    });
    assert_eq!(p.starts().len(), 1);
    server.stop();
}

#[test]
fn dispatch_failures_do_not_redispatch() {
    for (script, outcome, reason) in [
        (
            "missing",
            "failed",
            Some("worker program could not be launched"),
        ),
        ("no-ready", "failed", Some("worker readiness timed out")),
        ("abrupt", "unknown", None),
        ("eof-before-ready", "unknown", None),
        (
            "wrong-version",
            "failed",
            Some("worker protocol violation: unsupported version"),
        ),
        (
            "garbage",
            "failed",
            Some("worker protocol violation: invalid line or message type"),
        ),
        (
            "fatal-before-ready",
            "failed",
            Some("worker reported fatal during startup"),
        ),
    ] {
        let p = Profile::init();
        let server = p.serve(&p.config(script));
        if script == "missing" {
            assert_eq!(p.rpc(OWNER, &["doctor"])["checks"][2]["status"], "missing");
        }
        let id = p.create("bot", None);
        let control = p.acquire(OWNER, &id, "control");
        let args = submit_args(&id, "turn", "1", "2");
        assert_eq!(control["revision"], 2);
        let original = p.rpc(OWNER, &args);
        let end = p.wait_for(&id, "failure or channel lost", |s| {
            !s["attempt"]["outcome"].is_null() && s["writer"]["kind"] != "live"
        });
        assert_eq!(end["attempt"]["outcome"]["kind"], outcome, "{script}");
        assert_eq!(end["writer"]["kind"], "absent", "{script}");
        if let Some(reason) = reason {
            assert_eq!(end["attempt"]["outcome"]["reason"], reason);
        }
        assert_eq!(
            p.rpc(OWNER, &args)["operation_id"],
            original["operation_id"]
        );
        assert_eq!(p.starts().len(), usize::from(script != "missing"));
        let events = p.events(&id, 0);
        let tail = &events[events.len() - 2..];
        assert_eq!(
            tail[0]["kind"],
            if outcome == "failed" {
                "attempt.finished"
            } else {
                "attempt.unknown"
            }
        );
        if outcome == "failed" {
            assert_eq!(tail[0]["actor"]["type"], "engine");
        }
        assert_eq!(tail[1]["kind"], "writer.stopped");
        assert_eq!(tail[1]["data"]["proven"], true);
        assert_eq!(
            events
                .iter()
                .filter(|e| e["kind"] == "turn.admitted")
                .count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|e| e["kind"] == "writer.started")
                .count(),
            1
        );
        server.stop();
    }
}
