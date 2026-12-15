//! ENG-09: real engine and Node worker bundle; every provider executable is a local offline fake.
#![cfg(any(windows, target_os = "linux"))]

#[allow(dead_code)]
mod support;

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

use serde_json::{Value, json};
use support::{Process, Profile};

const KEY: &str = "fake-eng09-anthropic-secret";
const GEMINI: &str = "fake-eng09-gemini-secret";
const UNSAFE: &[&str] = &[
    KEY,
    GEMINI,
    "doctor-account@example.invalid",
    "doctor-fixture-account-id",
];

fn no_secrets(bytes: &[u8]) {
    assert!(
        UNSAFE.iter().all(|needle| !bytes
            .windows(needle.len())
            .any(|window| window == needle.as_bytes())),
        "provider secret or account data escaped the probe"
    );
}

fn scan_state(root: &Path) {
    for entry in fs::read_dir(root).unwrap() {
        let entry = entry.unwrap();
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            scan_state(&entry.path());
        } else {
            assert!(kind.is_file());
            // On Windows the empty mailbox lock file is locked exclusively, but contains no bytes.
            if entry.metadata().unwrap().len() != 0 {
                no_secrets(&fs::read(entry.path()).unwrap());
            }
        }
    }
}

fn audit(dir: &Path, file: &str) -> Vec<Value> {
    fs::read_to_string(dir.join(file))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

fn installed(name: &str) -> PathBuf {
    let path = PathBuf::from(
        env::var_os(name)
            .unwrap_or_else(|| panic!("run scripts/engine-check.mjs readiness to supply {name}")),
    );
    assert!(path.is_absolute() && path.is_file());
    path
}

#[test]
#[ignore = "run node scripts/engine-check.mjs readiness"]
fn eng09_invalid_auth_reports_both_routes_without_dispatch_or_secret_leakage() {
    let node = installed("VOCS_ENGINE_NODE");
    let worker = installed("VOCS_ENGINE_WORKER");
    let p = Profile::init();
    let fixtures = p.temp.0.join("fake-clis");
    fs::create_dir(&fixtures).unwrap();
    let stage =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/engine-doctor/stage.mjs");
    let mut generate = Command::new(&node);
    generate
        .env_clear()
        .arg(stage)
        .arg(&fixtures)
        .args(["subscription", "signed-out"]);
    if cfg!(windows) {
        generate.env("SystemRoot", env::var_os("SystemRoot").unwrap());
    }
    let mut make_binaries = Process::spawn(&mut generate, &p.temp.0);
    assert!(
        make_binaries.wait().success(),
        "could not generate fake readiness CLIs: {}",
        make_binaries.stderr()
    );
    let binaries: Value = serde_json::from_str(&make_binaries.stdout()).unwrap();
    for route in ["claude", "agy"] {
        let binary = Path::new(binaries[route].as_str().unwrap());
        assert!(binary.starts_with(&fixtures) && binary.is_file());
    }

    let home = p.temp.0.join("provider-home");
    fs::create_dir(&home).unwrap();
    let mut explicit = json!({
        "HOME":home, "APPDATA":home, "LOCALAPPDATA":home, "USERPROFILE":home,
        "TMPDIR":"{session_state}", "TMP":"{session_state}", "TEMP":"{session_state}",
        "ANTHROPIC_API_KEY":KEY, "GEMINI_API_KEY":GEMINI, "VOCS_ENG09_EXPLICIT":"fixture"
    });
    if cfg!(windows) {
        let windows = PathBuf::from(env::var_os("SystemRoot").unwrap());
        explicit["SystemRoot"] = json!(windows);
        explicit["PATH"] = json!(windows.join("System32"));
    } else {
        explicit["PATH"] = json!("/usr/bin:/bin");
    }
    let cfg = p.temp.0.join("readiness.json");
    // SDK fields are required by the engine's Pi Session config but are never used by doctor.
    fs::write(&cfg, json!({
        "worker":{"program":node,"args":[worker],"env":explicit},
        "resources":home,
        "harness":{"id":"pi","runtime":"sdk","model":{"provider":"offline","model":"fixture"},"sdk":home,"profile":home},
        "readiness":[{"route":"claude-code","binary":binaries["claude"]},{"route":"antigravity","binary":binaries["agy"]}]
    }).to_string()).unwrap();
    let server = p.serve(&cfg);
    let id = p.create("before-doctor", None);
    let events = p.events(&id, 0);
    assert_eq!(events.len(), 1);
    let db_path = p.state().join("engine.sqlite3");
    let before = fs::read(&db_path).unwrap();
    let doctor = p.rpc("owner", &["doctor"]);
    let checks = doctor["checks"].as_array().unwrap();
    assert_eq!(checks.len(), 7);
    assert_eq!(checks[5]["name"], "route.claude-code");
    assert_eq!(checks[5]["status"], "route_mismatch");
    assert_eq!(checks[5]["auth"], "subscription");
    assert_eq!(
        checks[5]["detail"],
        "Claude Code launch environment overrides the subscription route: ANTHROPIC_API_KEY."
    );
    assert_eq!(checks[5]["version"], "2.1.322 (Claude Code)");
    assert_eq!(doctor["readiness"]["state"], "fresh");
    assert!(doctor["readiness"]["checked_ms"].is_u64());
    assert_eq!(checks[6]["name"], "route.antigravity");
    assert_eq!(checks[6]["status"], "sign_in_needed");
    assert_eq!(checks[6].get("auth"), None);
    assert_eq!(p.events(&id, 0), events);
    assert_eq!(p.snapshot("owner", &id)["attempt"], Value::Null);
    assert_eq!(fs::read(db_path).unwrap(), before);
    assert_eq!(fs::read_dir(p.state().join("workers")).unwrap().count(), 0);

    let claude = audit(&fixtures, "claude.jsonl");
    assert_eq!(claude.len(), 2);
    assert_eq!(claude[0]["args"], json!(["--version"]));
    assert_eq!(claude[1]["args"], json!(["auth", "status", "--json"]));
    assert!(
        claude[1]["env"]
            .as_array()
            .unwrap()
            .contains(&json!("ANTHROPIC_API_KEY"))
    );
    let agy = audit(&fixtures, "agy.jsonl");
    assert_eq!(agy.len(), 3);
    assert_eq!(agy[0]["args"][0], "--settings");
    assert_eq!(agy[0]["args"][2], "acp");
    assert_eq!(agy[0]["args"].as_array().unwrap().len(), 3);
    assert_eq!(agy[1], json!({"method":"initialize"}));
    assert_eq!(agy[2], json!({"method":"session/list"}));
    assert!(
        !agy[0]["env"]
            .as_array()
            .unwrap()
            .contains(&json!("GEMINI_API_KEY"))
    );
    for launch in [&claude[0], &claude[1], &agy[0]] {
        let cwd = Path::new(launch["cwd"].as_str().unwrap());
        assert_eq!(cwd.parent(), Some(p.state().as_path()));
        assert!(
            cwd.file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("probe-")
        );
        let names = launch["env"].as_array().unwrap();
        assert!(names.contains(&json!("VOCS_ENG09_EXPLICIT")));
        // Inherited user/shell variables are not authorization to forward them.
        assert!(!names.iter().any(|v| v.as_str().is_some_and(
            |s| s.eq_ignore_ascii_case("USERNAME") || s.eq_ignore_ascii_case("SHELL")
        )));
    }
    scan_state(&p.state());
    server.stop();
    scan_state(&p.state());
    for entry in fs::read_dir(&p.temp.0).unwrap() {
        let entry = entry.unwrap();
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("stdout-") || name.starts_with("stderr-") {
            no_secrets(&fs::read(entry.path()).unwrap());
        }
    }
    for file in ["claude.jsonl", "agy.jsonl"] {
        no_secrets(&fs::read(fixtures.join(file)).unwrap());
    }
    println!(
        "ENG-09: Claude route_mismatch, Antigravity sign_in_needed; no dispatch or secret leakage"
    );
}
