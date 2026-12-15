use std::{fs, io, path::PathBuf};

use serde_json::{Value, json};
use vocs_engine_core::{Outcome, WriterState};
use vocs_engine_store::{Credentials, MAX_PAGE_EVENTS, Store};

use super::{COMPLETED, OWNER, Profile, str_field, submit_args, until};

#[test]
fn wrong_grant_scope_reports_not_found_and_does_not_revoke() {
    let p = Profile::init();
    let cfg = p.config(COMPLETED);
    let server = p.serve(&cfg);
    let id = p.create("bot", None);
    server.stop();
    p.issue("viewer", &id, &["--view"]);
    let typo = format!("{id}_typo");
    let response = p.invoke(
        None,
        &[
            "grant",
            "revoke",
            "--grant-file",
            p.grant("viewer").to_str().unwrap(),
            "--session-id",
            &typo,
        ],
        1,
    );
    assert_eq!(response["code"], "NOT_FOUND");
    let server = p.serve(&cfg);
    assert_eq!(p.snapshot("viewer", &id)["session_id"], id);
    server.stop();
}

#[test]
fn owner_store_errors_are_not_availability_errors() {
    let p = Profile::init();
    let err = p.invoke(
        None,
        &[
            "grant",
            "create",
            "--client-id",
            "viewer",
            "--session-id",
            "does-not-exist",
            "--view",
        ],
        1,
    );
    assert_eq!(err["code"], "NOT_FOUND");
    fs::remove_file(p.state().join("engine.sqlite3")).unwrap();
    let err = p.invoke(
        None,
        &[
            "grant",
            "create",
            "--client-id",
            "viewer",
            "--bot",
            "--view",
        ],
        3,
    );
    assert_eq!(err["exit_code"], 3);
}

#[test]
fn info_and_doctor_require_a_current_grant_without_requiring_session_access() {
    let p = Profile::init();
    let cfg = p.config(COMPLETED);
    for who in ["live", "revoked"] {
        // The health checks require a valid token, not a permission or Session.
        let grant = p.invoke(None, &["grant", "create", "--client-id", who, "--bot"], 0);
        p.write_grant(who, &grant);
    }
    let result = p.invoke(
        None,
        &[
            "grant",
            "revoke",
            "--bot",
            "--grant-file",
            p.grant("revoked").to_str().unwrap(),
        ],
        0,
    );
    assert_eq!(result["revoked"], 1);
    p.write_grant(
        "unissued",
        &json!({"client_id":"unissued","token":format!("unissued:{}", "0".repeat(48))}),
    );
    let server = p.serve(&cfg);
    for (command, outcome) in [("info", "info"), ("doctor", "doctor")] {
        for who in ["unissued", "revoked"] {
            p.rejects(who, &[command], "NOT_AUTHORIZED");
        }
        assert_eq!(p.rpc("live", &[command])["outcome"], outcome);
    }
    server.stop();
}

#[test]
fn workspace_creation_grant_does_not_expand_scope_or_permissions() {
    let p = Profile::init();
    let cfg = p.config("normal");
    let grant = p.invoke(
        None,
        &[
            "grant",
            "create",
            "--client-id",
            "creator",
            "--workspace",
            &p.workspace(),
            "--view",
            "--control",
        ],
        0,
    );
    p.write_grant("creator", &grant);
    let server = p.serve(&cfg);
    let create = |path| {
        [
            "session",
            "create",
            "--kind",
            "job",
            "--workspace",
            path,
            "--intent-id",
            "create",
        ]
    };
    let other = p.other_workspace();
    p.rejects("creator", &create(&other), "NOT_AUTHORIZED");
    let path = p.workspace();
    let admitted = p.rpc("creator", &create(&path));
    let id = str_field(&admitted, "session_id");
    p.acquire("creator", id, "control");
    p.rpc("creator", &submit_args(id, "turn", "1", "2"));
    let snapshot = until("creator pending approval", || {
        let view = p.snapshot("creator", id);
        view["attempt"]["pending_approval"]
            .is_object()
            .then_some(view)
    });
    let attempt = &snapshot["attempt"];
    p.rejects(
        "creator",
        &[
            "approval",
            "decide",
            "--session-id",
            id,
            "--attempt-id",
            str_field(attempt, "attempt_id"),
            "--approval-id",
            str_field(&attempt["pending_approval"], "approval_id"),
            "--decision",
            "deny",
            "--intent-id",
            "decision",
        ],
        "NOT_AUTHORIZED",
    );
    server.stop();
}

#[test]
fn control_transfer_and_release_fence_the_former_controller() {
    let p = Profile::init();
    let cfg = p.config(COMPLETED);
    let server = p.serve(&cfg);
    let id = p.create("bot", None);
    let control = p.acquire(OWNER, &id, "control");
    server.stop();
    p.issue("next", &id, &["--view", "--control"]);
    let server = p.serve(&cfg);
    let transfer = p.rpc(
        OWNER,
        &[
            "control",
            "transfer",
            "--session-id",
            &id,
            "--client-id",
            "next",
            "--generation",
            "1",
            "--revision",
            &control["revision"].to_string(),
            "--intent-id",
            "transfer",
        ],
    );
    assert_eq!(transfer["controller_generation"], 2);
    assert_eq!(p.snapshot("next", &id)["controller"], "next");
    p.rejects(
        OWNER,
        &submit_args(&id, "stale", "1", &transfer["revision"].to_string()),
        "STALE_CONTROLLER",
    );
    let release = p.rpc(
        "next",
        &[
            "control",
            "release",
            "--session-id",
            &id,
            "--generation",
            "2",
            "--revision",
            &transfer["revision"].to_string(),
            "--intent-id",
            "release",
        ],
    );
    assert!(p.snapshot(OWNER, &id)["controller"].is_null());
    p.rejects(
        "next",
        &submit_args(&id, "released", "2", &release["revision"].to_string()),
        "STALE_CONTROLLER",
    );
    server.stop();
}

#[test]
fn native_reference_is_private_and_passed_back_on_the_next_start() {
    let p = Profile::init();
    let server = p.serve(&p.config("native-ref"));
    let id = p.create("bot", None);
    p.acquire(OWNER, &id, "control");
    p.submit(&id, "turn-1");
    let first = p.wait_for(&id, "first turn completed", |s| {
        s["attempt"]["outcome"]["kind"] == "completed"
    });
    let state = p.state().join("workers").join(&id);
    let received = |pid| -> Value {
        serde_json::from_slice(&fs::read(state.join(format!("start-ref-{pid}.json"))).unwrap())
            .unwrap()
    };
    assert!(received(p.starts()[0]).is_null());
    p.rpc(
        OWNER,
        &[
            "session",
            "stop-worker",
            "--session-id",
            &id,
            "--generation",
            "1",
            "--writer",
            &first["writer"]["writer"].to_string(),
            "--intent-id",
            "stop-worker",
        ],
    );
    p.wait_for(&id, "proven worker stop", |s| {
        s["writer"]["kind"] == "absent"
    });
    p.submit(&id, "turn-2");
    let again = p.wait_for(&id, "second turn completed after a fresh start", |s| {
        s["attempt"]["outcome"]["kind"] == "completed"
            && s["attempt"]["attempt_id"] != first["attempt"]["attempt_id"]
    });
    let [_old, replacement] = p.starts().try_into().expect("two worker starts");
    assert_eq!(received(replacement), json!({"fixture":"resumable"}));
    assert!(!again.to_string().contains("resumable"));
    assert!(!json!(p.events(&id, 0)).to_string().contains("resumable"));
    server.stop();
}

#[test]
fn protocol_rejects_invalid_state_even_if_worker_later_claims_cancellation() {
    for (script, reason) in [
        (
            "invalid-bot-approval",
            "worker protocol violation: approval.requested in a Bot Session",
        ),
        (
            "wrong-attempt",
            "worker protocol violation: turn.finished does not name the active attempt",
        ),
    ] {
        let p = Profile::init();
        let server = p.serve(&p.config(script));
        let id = p.create("bot", None);
        p.acquire(OWNER, &id, "control");
        p.submit(&id, "turn");
        let end = p.wait_for(&id, "protocol violation settled", |s| {
            !s["attempt"]["outcome"].is_null() && s["writer"]["kind"] != "live"
        });
        assert_eq!(
            end["attempt"]["outcome"],
            json!({"kind":"failed","reason":reason})
        );
        assert_eq!(end["writer"]["kind"], "absent");
        assert!(end["attempt"]["pending_approval"].is_null());
        let events = p.events(&id, 0);
        assert!(events.iter().all(|e| !matches!(
            e["kind"].as_str(),
            Some("approval.requested" | "attempt.unknown")
        )));
        let outcomes: Vec<_> = events
            .iter()
            .filter(|e| e["kind"] == "attempt.finished")
            .collect();
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0]["actor"]["type"], "engine");
        assert_eq!(events.last().unwrap()["data"]["proven"], true);
        server.stop();
    }
}

#[test]
fn clean_engine_stop_records_proven_exit_for_all_live_workers() {
    let p = Profile::init();
    let cfg = p.config("graceful");
    let server = p.serve(&cfg);
    let ids = [p.create("bot-1", None), p.create("bot-2", None)];
    for (i, id) in ids.iter().enumerate() {
        p.acquire(OWNER, id, &format!("control-{i}"));
        p.submit(id, &format!("turn-{i}"));
        p.wait_for(id, "worker started turn", |s| s["seq"] == 7);
    }
    assert_eq!(p.starts().len(), 2);
    server.stop();
    let store = Store::open(
        p.state().join("engine.sqlite3"),
        Default::default(),
        &mut || 1,
    )
    .unwrap();
    let token = p.token(OWNER);
    let auth = Credentials {
        client: &OWNER.into(),
        token: &token,
    };
    for id in ids.into_iter().map(Into::into) {
        let view = store.snapshot(auth, &id).unwrap();
        assert_eq!(view.writer, WriterState::Absent);
        assert_eq!(view.attempt.unwrap().outcome, Some(Outcome::Cancelled));
        let tail = store
            .events(auth, &id, 7, MAX_PAGE_EVENTS, "clean-stop")
            .unwrap()
            .events;
        assert_eq!(
            tail.iter().map(|e| e.kind.as_str()).collect::<Vec<_>>(),
            ["attempt.finished", "writer.stopped"]
        );
        assert_eq!(tail[1].data["writer"], 1);
        assert_eq!(tail[1].data["proven"], true);
    }
}

#[test]
fn successor_does_not_recycle_approval_after_predecessor_channel_loss() {
    let p = Profile::init();
    let server = p.serve(&p.config("pending-eof"));
    let workspace = p.workspace();
    let id = p.create("job", Some(&workspace));
    p.acquire(OWNER, &id, "control");
    p.submit(&id, "turn");
    let pending = p.wait_for(&id, "predecessor reached approval", |s| {
        s["attempt"]["pending_approval"].is_object()
    });
    let old_approval = str_field(&pending["attempt"]["pending_approval"], "approval_id");
    fs::write(
        p.state().join("workers").join(&id).join("abandon-channel"),
        [],
    )
    .unwrap();
    let unknown = p.wait_for(&id, "channel lost", |s| {
        s["attempt"]["outcome"]["kind"] == "unknown" && s["writer"]["kind"] == "absent"
    });
    assert!(unknown["attempt"]["pending_approval"].is_null());
    let create = [
        "session",
        "create",
        "--kind",
        "job",
        "--workspace",
        &workspace,
        "--predecessor",
        &id,
        "--intent-id",
        "successor",
    ];
    p.rejects(OWNER, &create, "WORKSPACE_BUSY");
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
            "--writer-stopped",
            "--reason",
            "fixture channel lost and exit observed",
            "--intent-id",
            "reconcile",
        ],
    );
    let successor = p.rpc(OWNER, &create);
    let successor = str_field(&successor, "session_id");
    assert!(p.snapshot(OWNER, successor)["attempt"].is_null());
    assert!(
        !json!(p.events(successor, 0))
            .to_string()
            .contains(old_approval)
    );
    p.rejects(
        OWNER,
        &[
            "approval",
            "decide",
            "--session-id",
            successor,
            "--attempt-id",
            str_field(&pending["attempt"], "attempt_id"),
            "--approval-id",
            old_approval,
            "--decision",
            "allow_once",
            "--intent-id",
            "recycle",
        ],
        "INVALID_APPROVAL",
    );
    server.stop();
}

#[test]
fn admission_dispatches_once_when_reply_publication_fails_then_retries() {
    let p = Profile::init();
    let mut server = p.serve(&p.config("graceful"));
    let id = p.create("bot", None);
    let second = p.create("other-bot", None);
    p.acquire(OWNER, &id, "control");
    p.acquire(OWNER, &second, "other-control");
    let args = submit_args(&id, "retry-reply", "1", "2");
    let fault = ReplyFault::deny(&p);
    let mut waiting = p.spawn(Some(OWNER), &args);
    until("first reply publication failed", || {
        server.process.assert_running();
        server
            .process
            .stderr()
            .contains("reply publish failed")
            .then_some(())
    });
    until("dispatch happened before reply recovery", || {
        (p.starts().len() == 1).then_some(())
    });
    waiting.assert_running();
    drop(fault);
    assert_eq!(waiting.wait().code(), Some(0), "{}", waiting.stderr());
    let receipt: Value = serde_json::from_str(&waiting.stdout()).unwrap();
    assert_eq!(receipt["outcome"], "accepted");
    assert_eq!(receipt["revision"], 3);
    assert_eq!(receipt["operation_id"], p.rpc(OWNER, &args)["operation_id"]);
    assert_eq!(
        p.events(&id, 0)
            .iter()
            .filter(|e| e["kind"] == "turn.admitted")
            .count(),
        1
    );
    p.submit(&second, "second-turn");
    p.wait_for(&second, "second Session works", |s| s["seq"] == 7);
    assert_eq!(p.starts().len(), 2);
    server.stop();
}

struct ReplyFault<'a> {
    path: PathBuf,
    profile: &'a Profile,
}
impl<'a> ReplyFault<'a> {
    fn deny(profile: &'a Profile) -> Self {
        let fault = Self {
            path: profile.state().join("replies"),
            profile,
        };
        fault.set(true).expect("inject reply-directory write fault");
        let probe = fault.path.join("fault-probe");
        let denied = fs::File::create_new(&probe);
        if denied.is_ok() {
            drop(denied);
            fs::remove_file(probe).unwrap();
            panic!("fixture requires an OS account that honors the reply write denial");
        }
        fault
    }

    fn set(&self, deny: bool) -> io::Result<()> {
        #[cfg(windows)]
        {
            super::support::deny_file_creation(&self.path, deny, &self.profile.temp.0)
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = self.profile;
            fs::set_permissions(
                &self.path,
                fs::Permissions::from_mode(if deny { 0o500 } else { 0o700 }),
            )
        }
    }
}
impl Drop for ReplyFault<'_> {
    fn drop(&mut self) {
        if let Err(error) = self.set(false) {
            eprintln!("restore fixture directory: {error}");
            assert!(std::thread::panicking());
        }
    }
}
