use super::*;
use std::{
    fs,
    path::PathBuf,
    process::Command as Process,
    sync::atomic::{AtomicU32, Ordering},
};
use vocs_engine_core::{Effect, IdKind, Outcome, Phase, Terminal};

const FULL: Access = Access {
    view: true,
    control: true,
    approve: true,
};
const ALICE: &str = "alice";
const BOB: &str = "bob";
const NOW: u64 = 109;
fn clock() -> u64 {
    NOW
}

struct Db(PathBuf);
impl Db {
    fn new() -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        // Keep disposable files inside the worktree, even when the test binary lives elsewhere.
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("target");
        fs::create_dir_all(&root).unwrap();
        loop {
            let dir = root.join(format!(
                "store-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match fs::create_dir(&dir) {
                Ok(()) => return Self(dir),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => panic!("create test directory: {e}"),
            }
        }
    }
    fn path(&self) -> PathBuf {
        self.0.join("profile.sqlite")
    }
    fn open(&self) -> Store {
        Store::open(self.path(), Limits::default(), &mut clock).unwrap()
    }
}
impl Drop for Db {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

struct TestIds(u32);
impl Ids for TestIds {
    fn next(&mut self, kind: IdKind) -> String {
        self.0 += 1;
        format!("{kind:?}-{}", self.0)
    }
}

fn auth(id: &ClientId) -> Credentials<'_> {
    Credentials {
        client: id,
        token: if id.as_str() == ALICE {
            "fixture-a"
        } else {
            "fixture-b"
        },
    }
}
fn create(
    store: &mut Store,
    who: &ClientId,
    name: &str,
    workspace: Option<&str>,
    predecessor: Option<&SessionId>,
    ids: &mut TestIds,
) -> Result<Transition> {
    store.create(
        Intent {
            credentials: auth(who),
            id: &IntentId::new(name).unwrap(),
            canonical: name,
        },
        NewSession {
            kind: if workspace.is_some() {
                SessionKind::Job
            } else {
                SessionKind::Bot
            },
            workspace: workspace.map(str::to_owned),
            predecessor,
        },
        ids,
        &mut clock,
    )
}
fn admit(
    store: &mut Store,
    who: &ClientId,
    id: &SessionId,
    name: &str,
    command: Command,
    ids: &mut TestIds,
) -> Result<Transition> {
    store.admit(
        Intent {
            credentials: auth(who),
            id: &IntentId::new(name).unwrap(),
            canonical: name,
        },
        id,
        command,
        ids,
        &mut clock,
    )
}
fn bot(store: &mut Store, who: &ClientId, ids: &mut TestIds) -> SessionId {
    store
        .add_grant(auth(who), Scope::BotCreate, FULL, &mut clock)
        .unwrap();
    let id = create(store, who, "create", None, None, ids)
        .unwrap()
        .receipt
        .unwrap()
        .session_id;
    admit(
        store,
        who,
        &id,
        "acquire",
        Command::Acquire {
            generation: 0,
            expected_revision: 1,
        },
        ids,
    )
    .unwrap();
    id
}
fn submit(store: &mut Store, who: &ClientId, id: &SessionId, ids: &mut TestIds) -> Transition {
    admit(
        store,
        who,
        id,
        "submit",
        Command::Submit {
            generation: 1,
            expected_revision: 2,
            input: "fixture".into(),
        },
        ids,
    )
    .unwrap()
}
fn dispatch(t: &Transition) -> &AttemptId {
    let [Effect::Dispatch { attempt, .. }] = t.effects.as_slice() else {
        panic!("expected one dispatch")
    };
    attempt
}
fn obs(
    store: &mut Store,
    id: &SessionId,
    attempt: &AttemptId,
    observation: Observation,
    ids: &mut TestIds,
) {
    let t = store
        .observe(id, attempt, observation, ids, &mut clock)
        .unwrap();
    assert!(t.effects.is_empty() && t.receipt.is_none());
}

#[test]
fn child_process_crashes_and_exclusive_writer() {
    const MODE: &str = "VOCS_STORE_TEST_CHILD";
    const FILE: &str = "VOCS_STORE_TEST_DATABASE";
    let alice = ALICE.into();
    if let Ok(mode) = std::env::var(MODE) {
        let path = PathBuf::from(std::env::var_os(FILE).unwrap());
        let opening = Store::open(path, Limits::default(), &mut clock);
        if mode == "locked" {
            assert!(matches!(opening, Err(Error::InUse)));
            return;
        }
        let mut store = opening.unwrap();
        let id = SessionId::from("Session-1");
        let mut ids = TestIds(20);
        match mode.as_str() {
            "before" => store.fault = Some(Fault::BeforeCommit),
            "after" => store.fault = Some(Fault::AfterCommit),
            "intent" | "idle" => (),
            "starting" => store.fault = Some(Fault::Starting),
            _ => panic!("unknown mode"),
        }
        let t = submit(&mut store, &alice, &id, &mut ids);
        let writer = store.writer_started(&id, &mut clock).unwrap();
        assert_eq!(writer, 1);
        if mode == "intent" {
            std::process::exit(84);
        }
        obs(
            &mut store,
            &id,
            dispatch(&t),
            Observation::Starting,
            &mut ids,
        );
        if mode == "idle" {
            for observation in [
                Observation::Running,
                Observation::Finished(Terminal::Completed),
            ] {
                obs(&mut store, &id, dispatch(&t), observation, &mut ids);
            }
            store
                .writer_stopped(&id, writer, true, "first tree exited".into(), &mut clock)
                .unwrap();
            let snapshot = store.snapshot(auth(&alice), &id).unwrap();
            let second = admit(
                &mut store,
                &alice,
                &id,
                "replacement",
                Command::Submit {
                    generation: snapshot.generation,
                    expected_revision: snapshot.revision,
                    input: "second".into(),
                },
                &mut ids,
            )
            .unwrap();
            assert_eq!(store.writer_started(&id, &mut clock).unwrap(), 2);
            for observation in [
                Observation::Starting,
                Observation::Running,
                Observation::Finished(Terminal::Completed),
            ] {
                obs(&mut store, &id, dispatch(&second), observation, &mut ids);
            }
            store
                .writer_stopped(&id, writer, true, "late first report".into(), &mut clock)
                .unwrap();
            std::process::exit(85);
        }
        panic!("child missed fail point");
    }
    for (mode, exit) in [
        ("locked", 0),
        ("before", 81),
        ("after", 82),
        ("starting", 83),
        ("intent", 84),
    ] {
        let file = Db::new();
        let mut store = file.open();
        let id = bot(&mut store, &alice, &mut TestIds(0));
        assert_eq!(id.as_str(), "Session-1");
        let mut owner = Some(store);
        if mode == "locked" {
            assert!(matches!(
                Store::open(file.path(), Limits::default(), &mut clock),
                Err(Error::InUse)
            ));
        } else {
            drop(owner.take());
        }
        let child = Process::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "tests::child_process_crashes_and_exclusive_writer",
                "--nocapture",
            ])
            .env(MODE, mode)
            .env(FILE, file.path())
            .output()
            .unwrap();
        assert_eq!(
            child.status.code(),
            Some(exit),
            "{mode}: {}\n{}",
            String::from_utf8_lossy(&child.stdout),
            String::from_utf8_lossy(&child.stderr)
        );
        drop(owner);
        let mut store = file.open();
        let s = store.snapshot(auth(&alice), &id).unwrap();
        if mode == "locked" {
            assert_eq!(s.seq, 2);
            continue;
        }
        let writer_intent = matches!(mode, "intent" | "starting");
        let stored = if mode == "before" {
            assert_eq!(s.seq, 2);
            assert!(s.attempt.is_none());
            assert!(matches!(
                store.operation(auth(&alice), &"Operation-21".into()),
                Err(Error::Core(core::Error::NotFound))
            ));
            let admitted = submit(&mut store, &alice, &id, &mut TestIds(40));
            dispatch(&admitted);
            assert!(admitted.is_new);
            admitted.receipt.unwrap()
        } else {
            assert_eq!(
                s.seq,
                match mode {
                    "starting" => 7,
                    "intent" => 6,
                    _ => 4,
                }
            );
            assert_eq!(
                s.writer,
                if writer_intent {
                    core::WriterState::Unproven {
                        writer: 1,
                        reason: "engine restarted".into(),
                    }
                } else {
                    core::WriterState::Absent
                }
            );
            let a = s.attempt.unwrap();
            assert_eq!(
                a.phase,
                if mode == "starting" {
                    Phase::Starting
                } else {
                    Phase::Admitted
                }
            );
            assert_eq!(a.outcome, Some(Outcome::Unknown));
            let page = store
                .events(
                    auth(&alice),
                    &id,
                    s.seq - if writer_intent { 2 } else { 1 },
                    2,
                    "request",
                )
                .unwrap();
            let kinds: Vec<_> = page.events.iter().map(|e| e.kind.as_str()).collect();
            if writer_intent {
                assert_eq!(kinds, ["attempt.unknown", "writer.stopped"]);
            } else {
                assert_eq!(kinds, ["attempt.unknown"]);
            }
            store
                .operation(auth(&alice), &"Operation-21".into())
                .unwrap()
        };
        let again = submit(&mut store, &alice, &id, &mut TestIds(60));
        assert_eq!(again.receipt, Some(stored));
        assert!(!again.is_new && again.effects.is_empty() && again.events.is_empty());
        if mode != "before" {
            drop(store);
            let mut reopened = file.open();
            assert_eq!(reopened.snapshot(auth(&alice), &id).unwrap().seq, s.seq);
            if writer_intent {
                admit(
                    &mut reopened,
                    &alice,
                    &id,
                    "retake",
                    Command::Acquire {
                        generation: s.generation,
                        expected_revision: s.revision,
                    },
                    &mut TestIds(80),
                )
                .unwrap();
                admit(
                    &mut reopened,
                    &alice,
                    &id,
                    "reconcile",
                    Command::Reconcile {
                        generation: s.generation + 1,
                        reason: "owner verified exit".into(),
                        writer_stopped: true,
                    },
                    &mut TestIds(90),
                )
                .unwrap();
                let settled = reopened.snapshot(auth(&alice), &id).unwrap();
                assert_eq!(settled.writer, core::WriterState::Absent);
                assert_eq!(
                    settled.attempt.unwrap().outcome,
                    Some(core::Outcome::Interrupted {
                        reason: "owner verified exit".into(),
                        writer_stopped: true,
                    })
                );
            }
        }
    }
}

#[test]
fn crash_recovers_idle_live_writer_and_blocks_dispatch_and_successor() {
    let file = Db::new();
    let alice = ALICE.into();
    let mut ids = TestIds(0);
    let mut store = file.open();
    let path = "C:/fixture";
    store
        .add_grant(auth(&alice), Scope::WorkspaceCreate(path), FULL, &mut clock)
        .unwrap();
    let id = create(&mut store, &alice, "job", Some(path), None, &mut ids)
        .unwrap()
        .receipt
        .unwrap()
        .session_id;
    assert_eq!(id.as_str(), "Session-1");
    admit(
        &mut store,
        &alice,
        &id,
        "control",
        Command::Acquire {
            generation: 0,
            expected_revision: 1,
        },
        &mut ids,
    )
    .unwrap();
    drop(store);
    let child = Process::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "tests::child_process_crashes_and_exclusive_writer",
        ])
        .env("VOCS_STORE_TEST_CHILD", "idle")
        .env("VOCS_STORE_TEST_DATABASE", file.path())
        .output()
        .unwrap();
    assert_eq!(
        child.status.code(),
        Some(85),
        "{} {}",
        String::from_utf8_lossy(&child.stdout),
        String::from_utf8_lossy(&child.stderr)
    );
    let mut store = file.open();
    let recovered = store.snapshot(auth(&alice), &id).unwrap();
    assert_eq!(
        recovered.writer,
        core::WriterState::Unproven {
            writer: 2,
            reason: "engine restarted".into()
        }
    );
    assert_eq!(
        recovered.attempt.as_ref().unwrap().outcome,
        Some(core::Outcome::Completed)
    );
    let events = store
        .events(auth(&alice), &id, recovered.seq - 2, 2, "r")
        .unwrap()
        .events;
    assert_eq!(events[0].kind, "writer.report_ignored");
    assert_eq!(events[0].data["writer"], 1);
    assert_eq!(events[1].kind, "writer.stopped");
    assert_eq!(events[1].data["writer"], 2);
    assert!(matches!(
        create(
            &mut store,
            &alice,
            "successor",
            Some(path),
            Some(&id),
            &mut ids
        ),
        Err(Error::Core(core::Error::WorkspaceBusy))
    ));
    assert!(matches!(
        admit(
            &mut store,
            &alice,
            &id,
            "blocked",
            Command::Submit {
                generation: recovered.generation,
                expected_revision: recovered.revision,
                input: "next".into()
            },
            &mut ids
        ),
        Err(Error::Core(core::Error::RecoveryRequired))
    ));
    drop(store);
    assert_eq!(file.open().snapshot(auth(&alice), &id).unwrap(), recovered);
}

#[test]
fn oversized_stop_reason_does_not_change_writer() {
    let file = Db::new();
    let mut store = file.open();
    let alice = ALICE.into();
    let mut ids = TestIds(0);
    let id = bot(&mut store, &alice, &mut ids);
    let turn = submit(&mut store, &alice, &id, &mut ids);
    store.writer_started(&id, &mut clock).unwrap();
    store
        .channel_lost(&id, dispatch(&turn), &mut clock)
        .unwrap();
    let before = store.snapshot(auth(&alice), &id).unwrap();
    assert!(matches!(
        store.writer_stopped(&id, 1, false, "x".repeat(MAX_LINE_BYTES + 1), &mut clock),
        Err(Error::Core(core::Error::InvalidRequest))
    ));
    assert_eq!(store.snapshot(auth(&alice), &id).unwrap(), before);
    store
        .writer_stopped(&id, 1, false, "x".repeat(MAX_LINE_BYTES), &mut clock)
        .unwrap();
}

#[test]
fn native_reference_on_missing_session_is_not_found() {
    let file = Db::new();
    let store = file.open();
    assert!(matches!(
        store.native_ref(&"missing".into()),
        Err(Error::Core(core::Error::NotFound))
    ));
}

#[test]
fn native_reference_survives_reopen_and_is_not_a_client_fact() {
    let file = Db::new();
    let mut store = file.open();
    let alice = ALICE.into();
    let mut ids = TestIds(0);
    let id = bot(&mut store, &alice, &mut ids);
    let other = bot(&mut store, &BOB.into(), &mut ids);
    let turn = submit(&mut store, &alice, &id, &mut ids);
    store.writer_started(&id, &mut clock).unwrap();
    let attempt = dispatch(&turn);
    for observation in [Observation::Starting, Observation::Running] {
        obs(&mut store, &id, attempt, observation, &mut ids);
    }
    let admitted = turn.receipt.clone().unwrap();
    let reference = r#"{"adapter":"opaque-private-fixture"}"#;
    let before = store.snapshot(auth(&alice), &id).unwrap();
    let page = store
        .events(auth(&alice), &id, 0, MAX_PAGE_EVENTS, "r")
        .unwrap()
        .events;
    assert!(store.native_ref(&id).unwrap().is_none());
    store.set_native_ref(&id, reference).unwrap();
    assert!(matches!(
        store.set_native_ref(&id, "[]"),
        Err(Error::Core(core::Error::InvalidRequest))
    ));
    let oversized = format!(r#"{{"text":"{}"}}"#, "x".repeat(MAX_LINE_BYTES));
    assert!(matches!(
        store.set_native_ref(&id, &oversized),
        Err(Error::Core(core::Error::LimitExceeded))
    ));
    assert_eq!(store.snapshot(auth(&alice), &id).unwrap(), before);
    assert_eq!(
        store
            .events(auth(&alice), &id, 0, MAX_PAGE_EVENTS, "r")
            .unwrap()
            .events,
        page
    );
    assert_eq!(
        store
            .operation(auth(&alice), &admitted.operation_id)
            .unwrap(),
        admitted
    );
    assert!(store.native_ref(&other).unwrap().is_none());
    obs(
        &mut store,
        &id,
        attempt,
        Observation::Finished(Terminal::Completed),
        &mut ids,
    );
    store
        .writer_stopped(&id, 1, true, "worker exited".into(), &mut clock)
        .unwrap();
    drop(store);
    let store = file.open();
    assert_eq!(
        store.native_ref(&id).unwrap(),
        Some(serde_json::from_str(reference).unwrap())
    );
    assert_eq!(
        store.snapshot(auth(&alice), &id).unwrap().writer,
        core::WriterState::Absent
    );
}

#[test]
fn dead_approval_is_closed_once_and_completed_attempt_is_not_fenced() {
    let file = Db::new();
    let alice = ALICE.into();
    let bob = BOB.into();
    let mut ids = TestIds(0);
    let mut store = file.open();
    let dead = bot(&mut store, &alice, &mut ids);
    let completed = bot(&mut store, &bob, &mut ids);
    for (id, who) in [(&dead, &alice), (&completed, &bob)] {
        let t = submit(&mut store, who, id, &mut ids);
        let attempt = dispatch(&t);
        store.writer_started(id, &mut clock).unwrap();
        obs(&mut store, id, attempt, Observation::Starting, &mut ids);
        obs(&mut store, id, attempt, Observation::Running, &mut ids);
        if who == &alice {
            obs(
                &mut store,
                id,
                attempt,
                Observation::ApprovalRequested {
                    handle: "private".into(),
                    request: r#"{"title":"fixture"}"#.into(),
                },
                &mut ids,
            );
        } else {
            obs(
                &mut store,
                id,
                attempt,
                Observation::Finished(Terminal::Completed),
                &mut ids,
            );
        }
    }
    store
        .writer_stopped(&completed, 1, true, "exit proven".into(), &mut clock)
        .unwrap();
    let done = store.snapshot(auth(&bob), &completed).unwrap();
    for _ in 0..2 {
        drop(store);
        store = Store::open(file.path(), Limits::default(), &mut || NOW + 1).unwrap();
        assert_eq!(store.snapshot(auth(&bob), &completed).unwrap(), done);
        let s = store.snapshot(auth(&alice), &dead).unwrap();
        let a = s.attempt.unwrap();
        assert_eq!(s.seq, 9);
        assert_eq!(a.outcome, Some(Outcome::Unknown));
        assert!(a.pending_approval.is_none());
        assert!(s.controller.is_none());
        let page = store.events(auth(&alice), &dead, 6, 3, "r").unwrap();
        assert_eq!(
            page.events
                .iter()
                .map(|e| e.kind.as_str())
                .collect::<Vec<_>>(),
            ["approval.requested", "attempt.unknown", "writer.stopped"]
        );
        assert!(!page.events[0].data.contains_key("handle"));
        assert_eq!(page.events[1].ts_ms, NOW + 1);
        assert_eq!(
            page.events[1].actor,
            vocs_engine_protocol::ActorView::Engine { id: () }
        );
        assert_eq!(
            store
                .db
                .query_row("SELECT closed_ms,decision FROM approvals", [], |r| Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?
                )))
                .unwrap(),
            (110, None)
        );
    }
}

#[test]
fn foreign_malformed_and_newer_files_are_unchanged() {
    const WAL_FIXTURE: &str = "VOCS_STORE_TEST_WAL";
    if let Some(path) = std::env::var_os(WAL_FIXTURE) {
        let db = Connection::open(path).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE wal_only(x TEXT)",
        )
        .unwrap();
        std::process::exit(84);
    }
    for kind in ["malformed", "foreign", "unknown-table", "newer", "wal"] {
        let file = Db::new();
        let path = file.path();
        match kind {
            "wal" => {
                drop(file.open());
                let output = Process::new(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "tests::foreign_malformed_and_newer_files_are_unchanged",
                    ])
                    .env(WAL_FIXTURE, &path)
                    .output()
                    .unwrap();
                assert_eq!(output.status.code(), Some(84), "{:?}", output);
            }
            "malformed" => fs::write(&path, b"this is not a SQLite database").unwrap(),
            "foreign" => Connection::open(&path)
                .unwrap()
                .execute_batch("PRAGMA application_id=42; CREATE TABLE unrelated(x TEXT)")
                .unwrap(),
            "unknown-table" | "newer" => {
                drop(file.open());
                Connection::open(&path)
                    .unwrap()
                    .execute_batch(if kind == "newer" {
                        "PRAGMA user_version=3"
                    } else {
                        "CREATE TABLE unrelated(x TEXT)"
                    })
                    .unwrap();
            }
            _ => unreachable!(),
        }
        let bytes = || {
            ["profile.sqlite", "profile.sqlite-wal", "profile.sqlite-shm"].map(
                |name| match fs::read(file.0.join(name)) {
                    Ok(bytes) => Some(bytes),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => None,
                    Err(e) => panic!("read fixture: {e}"),
                },
            )
        };
        let before = bytes();
        if kind == "wal" {
            assert_eq!(&before[0].as_ref().unwrap()[18..20], &[2, 2]);
            assert!(before[1].as_ref().is_some_and(|s| s.len() > 32));
        }
        let result = Store::open(&path, Limits::default(), &mut clock);
        assert!(
            match kind {
                "malformed" => matches!(result, Err(Error::MalformedDatabase)),
                "newer" => matches!(result, Err(Error::NewerSchema(3))),
                "unknown-table" => matches!(result, Err(Error::UnknownSchema)),
                _ => matches!(result, Err(Error::ForeignDatabase)),
            },
            "{kind}"
        );
        assert!(
            bytes() == before,
            "refusing {kind} must not change the database or sidecars"
        );
    }
}

#[test]
fn read_grants_and_intent_conflicts_do_not_leak_or_write() {
    let file = Db::new();
    let mut store = file.open();
    let alice = ALICE.into();
    let bob = BOB.into();
    let mut ids = TestIds(0);
    let a = bot(&mut store, &alice, &mut ids);
    let b = bot(&mut store, &bob, &mut ids);
    let receipt = submit(&mut store, &alice, &a, &mut ids).receipt.unwrap();
    assert!(matches!(
        store.snapshot(auth(&bob), &a),
        Err(Error::Core(core::Error::NotAuthorized))
    ));
    assert!(matches!(
        store.events(auth(&bob), &a, 0, 1, "r"),
        Err(Error::Core(core::Error::NotAuthorized))
    ));
    assert!(matches!(
        store.operation(auth(&bob), &receipt.operation_id),
        Err(Error::Core(core::Error::NotFound))
    ));
    store
        .add_grant(auth(&alice), Scope::Session(&b), FULL, &mut clock)
        .unwrap();
    let conflict = store.admit(
        Intent {
            credentials: auth(&alice),
            id: &IntentId::new("submit").unwrap(),
            canonical: "other session",
        },
        &b,
        Command::Acquire {
            generation: 1,
            expected_revision: 2,
        },
        &mut ids,
        &mut clock,
    );
    assert!(matches!(
        conflict,
        Err(Error::Core(core::Error::IntentPayloadConflict))
    ));
    assert_eq!(store.snapshot(auth(&alice), &a).unwrap().seq, 3);
    assert_eq!(store.snapshot(auth(&alice), &b).unwrap().seq, 2);
    store
        .revoke_grant(auth(&alice), Scope::Session(&a), &mut clock)
        .unwrap();
    assert!(matches!(
        store.operation(auth(&alice), &receipt.operation_id),
        Err(Error::Core(core::Error::NotFound))
    ));
    assert!(matches!(
        create(&mut store, &alice, "create", None, None, &mut ids),
        Err(Error::Core(core::Error::NotAuthorized))
    ));
}

#[test]
fn successor_checks_predecessor_grant_and_both_counters() {
    let file = Db::new();
    let mut store = file.open();
    let alice = ALICE.into();
    let bob = BOB.into();
    let mut ids = TestIds(0);
    let path = "C:/fixture";
    for client in [&alice, &bob] {
        store
            .add_grant(auth(client), Scope::WorkspaceCreate(path), FULL, &mut clock)
            .unwrap();
    }
    let prior = create(&mut store, &alice, "job", Some(path), None, &mut ids)
        .unwrap()
        .receipt
        .unwrap()
        .session_id;
    assert!(matches!(
        create(&mut store, &bob, "next", Some(path), Some(&prior), &mut ids),
        Err(Error::Core(core::Error::NotAuthorized))
    ));
    store
        .add_grant(auth(&bob), Scope::Session(&prior), FULL, &mut clock)
        .unwrap();
    // Simulate a stale load at the persistence seam independently for seq and revision.
    for sql in [
        "UPDATE sessions SET seq=2",
        "UPDATE sessions SET revision=2",
    ] {
        let mut stale = facts::load(&store.db, &prior).unwrap();
        let tx = store.db.transaction().unwrap();
        tx.execute_batch(sql).unwrap();
        let event = core::Event {
            seq: 2,
            revision: 2,
            ts_ms: NOW,
            actor: core::Actor::Engine,
            kind: core::EventKind::Superseded {
                successor: prior.clone(),
            },
        };
        assert!(matches!(
            facts::persist(&tx, &mut stale, &[event]),
            Err(Error::Core(core::Error::RevisionConflict))
        ));
    }
    let next = create(&mut store, &bob, "next", Some(path), Some(&prior), &mut ids)
        .unwrap()
        .receipt
        .unwrap()
        .session_id;
    assert_eq!(
        store.snapshot(auth(&alice), &prior).unwrap().successor,
        Some(next.clone())
    );
    assert_eq!(
        store.snapshot(auth(&bob), &next).unwrap().predecessor,
        Some(prior)
    );
}

#[test]
fn observations_at_cap_and_encoded_event_pages() {
    use vocs_engine_protocol::{Reply, ReplyBody, Version};
    let file = Db::new();
    let mut store = Store::open(
        file.path(),
        Limits {
            max_operations: 1,
            max_input_bytes: 1024 * 1024,
        },
        &mut clock,
    )
    .unwrap();
    let alice = ALICE.into();
    let mut ids = TestIds(0);
    let id = bot(&mut store, &alice, &mut ids);
    let admission = admit(
        &mut store,
        &alice,
        &id,
        "chunky",
        Command::Submit {
            generation: 1,
            expected_revision: 2,
            input: "\n".repeat(1024 * 1024),
        },
        &mut ids,
    )
    .unwrap();
    let attempt = dispatch(&admission);
    store.writer_started(&id, &mut clock).unwrap();
    obs(&mut store, &id, attempt, Observation::Starting, &mut ids);
    obs(&mut store, &id, attempt, Observation::Running, &mut ids);
    let text = "a".repeat(2 * 1024 * 1024);
    obs(
        &mut store,
        &id,
        attempt,
        Observation::Transcript(format!(r#"{{"text":"{text}"}}"#)),
        &mut ids,
    );
    obs(
        &mut store,
        &id,
        attempt,
        Observation::Finished(Terminal::Completed),
        &mut ids,
    );
    assert!(matches!(
        admit(
            &mut store,
            &alice,
            &id,
            "second",
            Command::Submit {
                generation: 1,
                expected_revision: 5,
                input: "next".into()
            },
            &mut ids
        ),
        Err(Error::Core(core::Error::LimitExceeded))
    ));
    let request_id = "quote\"and\nnewline";
    let p = store
        .events(auth(&alice), &id, 2, MAX_PAGE_EVENTS, request_id)
        .unwrap();
    assert_eq!(p.high_water, 8);
    assert_eq!(
        p.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
        [3, 4, 5, 6]
    );
    let p2 = store
        .events(auth(&alice), &id, 6, MAX_PAGE_EVENTS, request_id)
        .unwrap();
    assert_eq!(p2.events.iter().map(|e| e.seq).collect::<Vec<_>>(), [7, 8]);
    for events in [p.events, p2.events] {
        let mut reply = serde_json::to_vec(&Reply {
            v: Version,
            request_id: request_id.into(),
            result: ReplyBody::Events { events },
        })
        .unwrap();
        reply.push(b'\n');
        Reply::decode(&reply).unwrap();
    }
    assert!(matches!(
        store.events(auth(&alice), &id, u64::MAX, 1, "r"),
        Err(Error::CursorAhead { high_water: 8 })
    ));
    assert!(
        store
            .events(auth(&alice), &id, 8, 1, "r")
            .unwrap()
            .events
            .is_empty()
    );
    store.db.execute_batch("PRAGMA ignore_check_constraints=ON; UPDATE events SET data='{\"event\":[]}' WHERE seq=7").unwrap();
    assert!(matches!(
        store.events(auth(&alice), &id, 6, 1, "r"),
        Err(Error::CorruptFacts)
    ));
}

#[test]
fn failed_commit_poisons_reads_and_writes_until_reopen() {
    let file = Db::new();
    let mut store = file.open();
    let alice = ALICE.into();
    let id = bot(&mut store, &alice, &mut TestIds(0));
    let error = store.write(|tx, _| {
        tx.execute_batch("INSERT INTO attempts (id,session_id,phase,stop_operation,awaiting_late,created_ms,updated_ms) VALUES ('dangling','Session-1','starting','missing',0,0,0)")?;
        Ok(())
    });
    assert!(matches!(error, Err(Error::WriteUncertain)));
    macro_rules! poisoned {
        ($call:expr) => {
            assert!(
                matches!($call, Err(Error::WriteUncertain)),
                "{}",
                stringify!($call)
            );
        };
    }
    let mut ids = TestIds(20);
    let attempt = "attempt".into();
    poisoned!(store.snapshot(auth(&alice), &id));
    poisoned!(store.events(auth(&alice), &id, 0, 1, "r"));
    poisoned!(store.operation(auth(&alice), &"Operation-2".into()));
    poisoned!(store.add_grant(auth(&alice), Scope::Session(&id), FULL, &mut clock));
    poisoned!(store.revoke_grant(auth(&alice), Scope::Session(&id), &mut clock));
    poisoned!(create(&mut store, &alice, "new", None, None, &mut ids));
    poisoned!(admit(
        &mut store,
        &alice,
        &id,
        "submit",
        Command::Submit {
            generation: 1,
            expected_revision: 2,
            input: "fixture".into()
        },
        &mut ids
    ));
    poisoned!(store.observe(&id, &attempt, Observation::Starting, &mut ids, &mut clock));
    poisoned!(store.channel_lost(&id, &attempt, &mut clock));
    drop(store);
    assert_eq!(file.open().snapshot(auth(&alice), &id).unwrap().seq, 2);
}

#[test]
fn idle_worker_stop_request_is_durable_and_duplicate_intents_have_no_effect() {
    let file = Db::new();
    let mut store = file.open();
    let alice = ALICE.into();
    let mut ids = TestIds(0);
    let id = bot(&mut store, &alice, &mut ids);
    let turn = submit(&mut store, &alice, &id, &mut ids);
    let writer = store.writer_started(&id, &mut clock).unwrap();
    for observation in [
        Observation::Starting,
        Observation::Running,
        Observation::Finished(Terminal::Completed),
    ] {
        obs(&mut store, &id, dispatch(&turn), observation, &mut ids);
    }
    let stop = || Command::StopWorker {
        generation: 1,
        writer,
    };
    let first = admit(&mut store, &alice, &id, "worker-stop", stop(), &mut ids).unwrap();
    assert_eq!(first.effects, [Effect::StopWriter { writer }]);
    let pending = store.snapshot(auth(&alice), &id).unwrap();
    assert_eq!(
        pending.writer,
        core::WriterState::Live {
            writer,
            stop_requested: true
        }
    );
    assert!(matches!(
        admit(
            &mut store,
            &alice,
            &id,
            "blocked",
            Command::Submit {
                generation: 1,
                expected_revision: pending.revision,
                input: "not yet".into(),
            },
            &mut ids
        ),
        Err(Error::Core(core::Error::InvalidState))
    ));
    let again = admit(
        &mut store,
        &alice,
        &id,
        "worker-stop-again",
        stop(),
        &mut ids,
    )
    .unwrap();
    assert!(again.is_new && again.events.is_empty() && again.effects.is_empty());
    let second = again.receipt.unwrap();
    assert_eq!(
        store.operation(auth(&alice), &second.operation_id).unwrap(),
        second
    );
    drop(store);
    // Crashing after the stop acknowledgement is not proof of termination.
    let mut store = file.open();
    let recovered = store.snapshot(auth(&alice), &id).unwrap();
    assert!(
        matches!(recovered.writer, core::WriterState::Unproven { writer: n, .. } if n == writer)
    );
    assert_eq!(recovered.attempt, pending.attempt);
    let retry = admit(&mut store, &alice, &id, "worker-stop", stop(), &mut ids).unwrap();
    assert_eq!(retry.receipt, first.receipt);
    assert!(!retry.is_new && retry.effects.is_empty() && retry.events.is_empty());
}

#[test]
fn completed_job_reserves_workspace_until_writer_stop_is_proven() {
    let file = Db::new();
    let mut store = file.open();
    let alice = ALICE.into();
    let mut ids = TestIds(0);
    let path = "C:/fixture";
    store
        .add_grant(auth(&alice), Scope::WorkspaceCreate(path), FULL, &mut clock)
        .unwrap();
    let a = create(&mut store, &alice, "a", Some(path), None, &mut ids)
        .unwrap()
        .receipt
        .unwrap()
        .session_id;
    let b = create(&mut store, &alice, "b", Some(path), None, &mut ids)
        .unwrap()
        .receipt
        .unwrap()
        .session_id;
    for id in [&a, &b] {
        admit(
            &mut store,
            &alice,
            id,
            id.as_str(),
            Command::Acquire {
                generation: 0,
                expected_revision: 1,
            },
            &mut ids,
        )
        .unwrap();
    }
    let turn = submit(&mut store, &alice, &a, &mut ids);
    let attempt = dispatch(&turn);
    store.writer_started(&a, &mut clock).unwrap();
    for observation in [
        Observation::Starting,
        Observation::Running,
        Observation::Finished(Terminal::Completed),
    ] {
        obs(&mut store, &a, attempt, observation, &mut ids);
    }
    let other = || Command::Submit {
        generation: 1,
        expected_revision: 2,
        input: "other".into(),
    };
    assert!(matches!(
        admit(&mut store, &alice, &b, "other", other(), &mut ids),
        Err(Error::Core(core::Error::WorkspaceBusy))
    ));
    store
        .writer_stopped(&a, 1, true, "exit proven".into(), &mut clock)
        .unwrap();
    assert!(admit(&mut store, &alice, &b, "other", other(), &mut ids).is_ok());
}

#[test]
fn unknown_workspace_writer_blocks_other_jobs_until_reconciled() {
    let file = Db::new();
    let mut store = file.open();
    let alice = ALICE.into();
    let mut ids = TestIds(0);
    let path = "C:/fixture";
    store
        .add_grant(auth(&alice), Scope::WorkspaceCreate(path), FULL, &mut clock)
        .unwrap();
    let job = |s: &mut Store, name, ids: &mut TestIds| {
        create(s, &alice, name, Some(path), None, ids)
            .unwrap()
            .receipt
            .unwrap()
            .session_id
    };
    let a = job(&mut store, "first job", &mut ids);
    let b = job(&mut store, "other job", &mut ids);
    for id in [&a, &b] {
        // Intent IDs are client-wide, not scoped to each job.
        admit(
            &mut store,
            &alice,
            id,
            id.as_str(),
            Command::Acquire {
                generation: 0,
                expected_revision: 1,
            },
            &mut ids,
        )
        .unwrap();
    }
    let first = submit(&mut store, &alice, &a, &mut ids);
    let attempt = dispatch(&first);
    store.channel_lost(&a, attempt, &mut clock).unwrap();
    let other = || Command::Submit {
        generation: 1,
        expected_revision: 2,
        input: "other".into(),
    };
    assert!(matches!(
        admit(&mut store, &alice, &b, "try other", other(), &mut ids),
        Err(Error::Core(core::Error::WorkspaceBusy))
    ));
    assert_eq!(store.snapshot(auth(&alice), &b).unwrap().seq, 2);
    admit(
        &mut store,
        &alice,
        &a,
        "recover",
        Command::Acquire {
            generation: 2,
            expected_revision: 4,
        },
        &mut ids,
    )
    .unwrap();
    admit(
        &mut store,
        &alice,
        &a,
        "reconcile",
        Command::Reconcile {
            generation: 3,
            reason: "fixture writer stopped".into(),
            writer_stopped: true,
        },
        &mut ids,
    )
    .unwrap();
    let t = admit(&mut store, &alice, &b, "try other", other(), &mut ids).unwrap();
    let next = dispatch(&t);
    obs(
        &mut store,
        &b,
        next,
        Observation::DispatchFailed {
            reason: "fixture startup failed".into(),
        },
        &mut ids,
    );
    drop(store);
    let store = file.open();
    assert_eq!(
        store
            .snapshot(auth(&alice), &b)
            .unwrap()
            .attempt
            .unwrap()
            .outcome,
        Some(Outcome::Failed {
            reason: "fixture startup failed".into()
        })
    );
    assert!(
        store
            .snapshot(auth(&alice), &a)
            .unwrap()
            .reconciled
            .contains(attempt)
    );
}

#[test]
fn chat_rejects_stale_revision_and_replays_receipt_without_dispatch() {
    let file = Db::new();
    let owner = "owner".into();
    let mut store = file.open();
    let path = "/scratch";
    let route = ChatRoute::new(
        vocs_engine_protocol::worker::RouteName::ClaudeCode,
        "local",
        "model",
        path,
    )
    .unwrap();
    for scope in [Scope::BotCreate, Scope::WorkspaceCreate(path)] {
        store
            .add_grant(auth(&owner), scope, FULL, &mut clock)
            .unwrap();
    }
    let mut store = store.into_chat(auth(&owner), route).unwrap();
    let mut ids = TestIds(0);
    let id = create(&mut store, &owner, "live", Some(path), None, &mut ids)
        .unwrap()
        .receipt
        .unwrap()
        .session_id;
    admit(
        &mut store,
        &owner,
        &id,
        "acquire",
        Command::Acquire {
            generation: 0,
            expected_revision: 1,
        },
        &mut ids,
    )
    .unwrap();
    let stale = Command::Submit {
        generation: 1,
        expected_revision: 1,
        input: "stale".into(),
    };
    assert!(admit(&mut store, &owner, &id, "stale", stale, &mut ids).is_err());
    let first = submit(&mut store, &owner, &id, &mut ids);
    dispatch(&first);
    let again = submit(&mut store, &owner, &id, &mut ids);
    assert!(!again.is_new && again.effects.is_empty() && again.events.is_empty());
    assert_eq!(
        again.receipt.unwrap().operation_id,
        first.receipt.unwrap().operation_id
    );
}

#[test]
fn interactive_route_fences_offline_mailbox_and_other_profiles() {
    use vocs_engine_protocol::worker::RouteName::{Antigravity, ClaudeCode};
    let file = Db::new();
    let owner = "owner".into();
    let mut store = file.open();
    let path = "/scratch";
    let route = ChatRoute::new(ClaudeCode, "local", "model", path).unwrap();
    store
        .add_grant(auth(&owner), Scope::WorkspaceCreate(path), FULL, &mut clock)
        .unwrap();
    assert!(store.into_chat(auth(&owner), route.clone()).is_err());
    let mut store = file.open();
    store
        .add_grant(auth(&owner), Scope::BotCreate, FULL, &mut clock)
        .unwrap();
    let mut store = store.into_chat(auth(&owner), route.clone()).unwrap();
    let mut ids = TestIds(0);
    assert!(create(&mut store, &owner, "bot", None, None, &mut ids).is_err());
    let receipt = create(&mut store, &owner, "live", Some(path), None, &mut ids)
        .unwrap()
        .receipt
        .unwrap();
    let id = receipt.session_id;
    drop(store);
    let mut offline = file.open();
    assert!(offline.snapshot(auth(&owner), &id).is_err());
    assert!(
        offline
            .operation(auth(&owner), &receipt.operation_id)
            .is_err()
    );
    assert!(create(&mut offline, &owner, "live", Some(path), None, &mut ids).is_err());
    assert!(
        admit(
            &mut offline,
            &owner,
            &id,
            "control",
            Command::Acquire {
                generation: 0,
                expected_revision: 1
            },
            &mut ids
        )
        .is_err()
    );
    drop(offline);
    for (provider, profile, model) in [
        (ClaudeCode, "other", "model"),
        (ClaudeCode, "local", "other"),
        (Antigravity, "local", "model"),
    ] {
        let other = file
            .open()
            .into_chat(
                auth(&owner),
                ChatRoute::new(provider, profile, model, path).unwrap(),
            )
            .unwrap();
        assert!(other.snapshot(auth(&owner), &id).is_err());
    }
    let mut reopened = file.open().into_chat(auth(&owner), route).unwrap();
    assert_eq!(reopened.snapshot(auth(&owner), &id).unwrap().revision, 1);
    reopened
        .revoke_grant(auth(&owner), Scope::WorkspaceCreate(path), &mut clock)
        .unwrap();
    assert!(reopened.snapshot(auth(&owner), &id).is_err());
}

#[test]
fn legacy_sessions_are_explicitly_offline_after_migration() {
    let file = Db::new();
    let previous = schema::TEST_STEPS.replace(&[schema::V1]);
    let mut store = file.open();
    let alice = ALICE.into();
    store
        .add_grant(auth(&alice), Scope::BotCreate, FULL, &mut clock)
        .unwrap();
    let id = create(&mut store, &alice, "legacy", None, None, &mut TestIds(0))
        .unwrap()
        .receipt
        .unwrap()
        .session_id;
    drop(store);
    schema::TEST_STEPS.set(previous);
    let store = file.open();
    assert_eq!(pragma_i64(&store.db, "user_version"), 2);
    assert_eq!(
        store
            .db
            .query_row(
                "SELECT route FROM sessions WHERE id=?1",
                [id.as_str()],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
        "pi:offline"
    );
    assert!(store.snapshot(auth(&alice), &id).is_ok());
}

#[test]
fn empty_file_can_finish_initialization() {
    let file = Db::new();
    // A first opener can die between creating this inode and committing the schema.
    fs::write(file.path(), []).unwrap();
    let store = file.open();
    assert_eq!(pragma_i64(&store.db, "user_version"), 2);
    drop(store);
    assert_eq!(pragma_i64(&file.open().db, "user_version"), 2);
}

fn pragma_i64(db: &Connection, name: &str) -> i64 {
    db.pragma_query_value(None, name, |r| r.get(0)).unwrap()
}

#[test]
fn open_migrates_reopens_and_rolls_back_failed_steps() {
    use schema::{Migration, TEST_STEPS, V1};
    const V2_OBJECTS: &[(&str, &str)] = &[
        V1.objects[0],
        V1.objects[1],
        V1.objects[2],
        V1.objects[3],
        V1.objects[4],
        V1.objects[5],
        V1.objects[6],
        V1.objects[7],
        V1.objects[8],
        V1.objects[9],
        ("table", "v2_facts"),
        V1.objects[10],
    ];
    const SECOND: Migration = Migration {
        sql: "CREATE TABLE v2_facts (value TEXT NOT NULL) STRICT; INSERT INTO v2_facts VALUES ('second')",
        objects: V2_OBJECTS,
    };
    const V2: &[Migration] = &[V1, SECOND];
    const BROKEN: &[Migration] = &[
        V1,
        SECOND,
        Migration {
            sql: "ALTER TABLE v2_facts ADD COLUMN extra TEXT",
            objects: V2_OBJECTS,
        },
        Migration {
            sql: "INSERT INTO absent_table VALUES ('fail')",
            objects: V2_OBJECTS,
        },
    ];
    const WRONG_INVENTORY: &[Migration] = &[
        V1,
        SECOND,
        Migration {
            sql: "CREATE TABLE unexpected (value TEXT) STRICT",
            objects: V2_OBJECTS,
        },
    ];
    let file = Db::new();
    let previous = TEST_STEPS.replace(&[V1]);
    drop(file.open());
    TEST_STEPS.set(V2);
    for _ in 0..2 {
        let store = file.open();
        assert_eq!(pragma_i64(&store.db, "user_version"), 2);
        assert_eq!(
            store
                .db
                .query_row("SELECT value FROM v2_facts", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "second"
        );
    }
    TEST_STEPS.set(&[V1]);
    let before = fs::read(file.path()).unwrap();
    assert!(matches!(
        Store::open(file.path(), Limits::default(), &mut clock),
        Err(Error::NewerSchema(2))
    ));
    assert!(fs::read(file.path()).unwrap() == before);
    TEST_STEPS.set(WRONG_INVENTORY);
    assert!(matches!(
        Store::open(file.path(), Limits::default(), &mut clock),
        Err(Error::UnknownSchema)
    ));
    assert!(fs::read(file.path()).unwrap() == before);
    TEST_STEPS.set(BROKEN);
    assert!(matches!(
        Store::open(file.path(), Limits::default(), &mut clock),
        Err(Error::Sql(_))
    ));
    assert!(fs::read(file.path()).unwrap() == before);
    TEST_STEPS.set(V2);
    let store = file.open();
    assert_eq!(pragma_i64(&store.db, "user_version"), 2);
    assert!(store.db.prepare("SELECT extra FROM v2_facts").is_err());
    TEST_STEPS.set(previous);
}

#[test]
fn client_events_fit_with_any_valid_correlation_id() {
    use vocs_engine_protocol::{ActorView, EventLine, Reply, ReplyBody, Version};
    let file = Db::new();
    let mut store = file.open();
    let alice = ALICE.into();
    let mut ids = TestIds(0);
    let id = bot(&mut store, &alice, &mut ids);
    let correlation = "\0".repeat(200);
    let reply_bytes = |events| {
        serde_json::to_vec(&Reply {
            v: Version,
            request_id: correlation.clone(),
            result: ReplyBody::Events { events },
        })
        .unwrap()
        .len()
            + 1
    };
    let base = EventLine {
        v: Version,
        session_id: id.as_str().into(),
        seq: 3,
        revision: 3,
        ts_ms: NOW,
        actor: ActorView::Client { id: ALICE.into() },
        kind: "turn.admitted".into(),
        data: serde_json::from_value(
            serde_json::json!({"attempt_id":"Attempt-5","input":{"text":""}}),
        )
        .unwrap(),
    };
    let fitting = (MAX_LINE_BYTES - reply_bytes(vec![base])) / 6;
    let command = |n| Command::Submit {
        generation: 1,
        expected_revision: 2,
        input: "\0".repeat(n),
    };
    assert!(
        matches!(
            admit(
                &mut store,
                &alice,
                &id,
                "near edge",
                command(fitting + 1),
                &mut ids
            ),
            Err(Error::Core(core::Error::LimitExceeded))
        ),
        "one extra escaped character must be refused"
    );
    assert_eq!(store.snapshot(auth(&alice), &id).unwrap().seq, 2);
    let t = admit(&mut store, &alice, &id, "fits", command(fitting), &mut ids).unwrap();
    let attempt = dispatch(&t);
    let p = store.events(auth(&alice), &id, 2, 1, &correlation).unwrap();
    assert_eq!(p.events.len(), 1);
    assert!(reply_bytes(p.events) <= MAX_LINE_BYTES);
    store.channel_lost(&id, attempt, &mut clock).unwrap();
    admit(
        &mut store,
        &alice,
        &id,
        "recover",
        Command::Acquire {
            generation: 2,
            expected_revision: 4,
        },
        &mut ids,
    )
    .unwrap();
    let reconcile = |reason| Command::Reconcile {
        generation: 3,
        reason,
        writer_stopped: true,
    };
    let too_large = "\0".repeat(1024 * 1024);
    assert!(matches!(
        admit(
            &mut store,
            &alice,
            &id,
            "reconcile",
            reconcile(too_large),
            &mut ids
        ),
        Err(Error::Core(core::Error::LimitExceeded))
    ));
    assert_eq!(
        store
            .snapshot(auth(&alice), &id)
            .unwrap()
            .attempt
            .unwrap()
            .outcome,
        Some(Outcome::Unknown)
    );
    admit(
        &mut store,
        &alice,
        &id,
        "reconcile",
        reconcile("fixture writer stopped".into()),
        &mut ids,
    )
    .unwrap();
    assert_eq!(
        store
            .events(auth(&alice), &id, 5, 1, &correlation)
            .unwrap()
            .events[0]
            .kind,
        "attempt.reconciled"
    );
}

#[test]
fn event_page_rejects_invalid_bounds_and_reports_oversize_observation() {
    let file = Db::new();
    let mut store = file.open();
    let alice = ALICE.into();
    let mut ids = TestIds(0);
    let id = bot(&mut store, &alice, &mut ids);
    for count in [0, MAX_PAGE_EVENTS + 1] {
        assert!(matches!(
            store.events(auth(&alice), &id, 0, count, "r"),
            Err(Error::Core(core::Error::InvalidRequest))
        ));
    }
    let wide = "\u{1f989}".repeat(200);
    assert!(store.events(auth(&alice), &id, 0, 1, &wide).is_ok());
    for invalid in [String::new(), wide + "a"] {
        assert!(matches!(
            store.events(auth(&alice), &id, 0, 1, &invalid),
            Err(Error::Core(core::Error::InvalidRequest))
        ));
    }
    let t = submit(&mut store, &alice, &id, &mut ids);
    let attempt = dispatch(&t);
    store.writer_started(&id, &mut clock).unwrap();
    obs(&mut store, &id, attempt, Observation::Starting, &mut ids);
    let object = format!(r#"{{"text":"{}"}}"#, "x".repeat(MAX_LINE_BYTES - 11));
    assert_eq!(object.len(), MAX_LINE_BYTES);
    obs(
        &mut store,
        &id,
        attempt,
        Observation::Transcript(object),
        &mut ids,
    );
    let p = store.events(auth(&alice), &id, 4, 2, "r").unwrap();
    assert_eq!(p.high_water, 6);
    assert_eq!(p.events.len(), 1);
    assert!(matches!(
        store.events(auth(&alice), &id, 5, 1, "r"),
        Err(Error::EventDoesNotFit)
    ));
}

#[test]
fn open_refuses_unrepresentable_configured_limits() {
    for (limits, name) in [
        (
            Limits {
                max_operations: 65_537,
                ..Limits::default()
            },
            "max_operations",
        ),
        (
            Limits {
                max_input_bytes: 4 * 1024 * 1024 + 1,
                ..Limits::default()
            },
            "max_input_bytes",
        ),
    ] {
        let file = Db::new();
        let Err(error) = Store::open(file.path(), limits, &mut clock) else {
            panic!("open silently accepted {name}");
        };
        assert!(error.to_string().contains(name));
        assert!(!file.path().exists());
    }
    let file = Db::new();
    let limits = Limits {
        max_operations: 65_536,
        max_input_bytes: 4 * 1024 * 1024,
    };
    assert_eq!(
        Store::open(file.path(), limits, &mut clock).unwrap().limits,
        limits
    );
}

#[test]
fn create_retry_and_creation_scope_are_separate() {
    let file = Db::new();
    let alice = ALICE.into();
    let bob = BOB.into();
    let mut ids = TestIds(0);
    let mut store = file.open();
    let path = "C:/fixture";
    for (tag, scope, workspace) in [
        ("bot", Scope::BotCreate, None),
        ("job", Scope::WorkspaceCreate(path), Some(path)),
    ] {
        for client in [&alice, &bob] {
            store
                .add_grant(auth(client), scope, FULL, &mut clock)
                .unwrap();
        }
        let before = create(&mut store, &alice, tag, workspace, None, &mut ids).unwrap();
        assert!(before.is_new);
        let receipt = before.receipt.unwrap();
        assert!(matches!(
            store.snapshot(auth(&bob), &receipt.session_id),
            Err(Error::Core(core::Error::NotAuthorized))
        ));
        assert!(matches!(
            store.events(auth(&bob), &receipt.session_id, 0, 1, "r"),
            Err(Error::Core(core::Error::NotAuthorized))
        ));
        assert!(matches!(
            store.operation(auth(&bob), &receipt.operation_id),
            Err(Error::Core(core::Error::NotFound))
        ));
        store.revoke_grant(auth(&alice), scope, &mut clock).unwrap();
        drop(store);
        store = file.open();
        let retry = create(&mut store, &alice, tag, workspace, None, &mut ids).unwrap();
        assert!(!retry.is_new && retry.events.is_empty() && retry.effects.is_empty());
        assert_eq!(retry.receipt, Some(receipt.clone()));
        assert_eq!(
            store
                .snapshot(auth(&alice), &receipt.session_id)
                .unwrap()
                .seq,
            1
        );
    }
    for table in ["sessions", "operations"] {
        let count: i64 = store
            .db
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2);
    }
}

#[test]
fn approval_stop_and_late_evidence_survive_storage() {
    use vocs_engine_core::Decision;
    use vocs_engine_protocol::ActorView;
    let file = Db::new();
    let alice = ALICE.into();
    let mut ids = TestIds(0);
    let mut store = file.open();
    let id = bot(&mut store, &alice, &mut ids);
    let t = submit(&mut store, &alice, &id, &mut ids);
    let old = dispatch(&t).clone();
    store.writer_started(&id, &mut clock).unwrap();
    obs(&mut store, &id, &old, Observation::Starting, &mut ids);
    obs(&mut store, &id, &old, Observation::Running, &mut ids);
    obs(
        &mut store,
        &id,
        &old,
        Observation::ApprovalRequested {
            handle: "private".into(),
            request: "{}".into(),
        },
        &mut ids,
    );
    let approval = store
        .snapshot(auth(&alice), &id)
        .unwrap()
        .attempt
        .unwrap()
        .pending_approval
        .unwrap()
        .id;
    let t = admit(
        &mut store,
        &alice,
        &id,
        "approve",
        Command::DecideApproval {
            approval: approval.clone(),
            attempt: old.clone(),
            decision: Decision::AllowOnce,
        },
        &mut ids,
    )
    .unwrap();
    assert_eq!(
        t.effects,
        vec![Effect::DeliverDecision {
            attempt: old.clone(),
            handle: "private".into(),
            decision: Decision::AllowOnce
        }]
    );
    let t = admit(
        &mut store,
        &alice,
        &id,
        "stop",
        Command::Stop {
            generation: 1,
            attempt: old.clone(),
        },
        &mut ids,
    )
    .unwrap();
    let stopped = t.receipt.unwrap();
    assert_eq!(
        t.effects,
        vec![Effect::RequestStop {
            attempt: old.clone()
        }]
    );
    store.channel_lost(&id, &old, &mut clock).unwrap();
    drop(store);
    let mut store = file.open();
    let facts = store
        .events(auth(&alice), &id, 0, MAX_PAGE_EVENTS, "r")
        .unwrap();
    assert_eq!(
        facts.events[2].actor,
        ActorView::Client { id: ALICE.into() }
    );
    assert_eq!(
        facts.events[5].actor,
        ActorView::Worker {
            id: old.as_str().into()
        }
    );
    let s = store.snapshot(auth(&alice), &id).unwrap();
    assert_eq!(s.attempt.unwrap().stop_requested, Some(stopped));
    assert_eq!(
        store
            .db
            .query_row(
                "SELECT closed_ms,decision FROM approvals WHERE id=?1",
                [approval.as_str()],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            )
            .unwrap(),
        (NOW as i64, "allow_once".into())
    );
    admit(
        &mut store,
        &alice,
        &id,
        "recover",
        Command::Acquire {
            generation: s.generation,
            expected_revision: s.revision,
        },
        &mut ids,
    )
    .unwrap();
    admit(
        &mut store,
        &alice,
        &id,
        "reconcile",
        Command::Reconcile {
            generation: 3,
            reason: "fixture writer stopped".into(),
            writer_stopped: true,
        },
        &mut ids,
    )
    .unwrap();
    let s = store.snapshot(auth(&alice), &id).unwrap();
    assert!(s.reconciled.contains(&old));
    let next = admit(
        &mut store,
        &alice,
        &id,
        "next turn",
        Command::Submit {
            generation: 3,
            expected_revision: s.revision,
            input: "next".into(),
        },
        &mut ids,
    )
    .unwrap();
    let next = dispatch(&next);
    obs(
        &mut store,
        &id,
        &old,
        Observation::Finished(Terminal::Completed),
        &mut ids,
    );
    let s = store.snapshot(auth(&alice), &id).unwrap();
    assert!(!s.reconciled.contains(&old));
    assert_eq!(s.attempt.unwrap().id, *next);
    assert_eq!(
        store
            .db
            .query_row(
                "SELECT outcome,awaiting_late FROM attempts WHERE id=?1",
                [old.as_str()],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            )
            .unwrap(),
        ("completed".into(), 0)
    );
}

#[test]
fn open_sets_sqlite_durability_and_ownership_pragmas() {
    // FULL is already a bundled SQLite default; start from a different setting to test the assignment.
    let db = Connection::open_in_memory().unwrap();
    db.pragma_update(None, "synchronous", "OFF").unwrap();
    configure(&db).unwrap();
    assert_eq!(
        pragma_i64(&db, "synchronous"),
        2,
        "explicit synchronous=FULL"
    );
    let file = Db::new();
    let store = file.open();
    for (name, value) in [
        ("busy_timeout", 0),
        ("synchronous", 2),
        ("trusted_schema", 0),
        ("foreign_keys", 1),
        ("application_id", schema::APP_ID),
        ("user_version", 2),
    ] {
        assert_eq!(pragma_i64(&store.db, name), value, "{name}");
    }
    for (name, value) in [("locking_mode", "exclusive"), ("journal_mode", "delete")] {
        assert_eq!(
            store
                .db
                .pragma_query_value(None, name, |r| r.get::<_, String>(0))
                .unwrap(),
            value,
            "{name}"
        );
    }
}
