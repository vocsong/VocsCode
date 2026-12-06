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
            "starting" => store.fault = Some(Fault::Starting),
            _ => panic!("unknown mode"),
        }
        let t = submit(&mut store, &alice, &id, &mut ids);
        obs(
            &mut store,
            &id,
            dispatch(&t),
            Observation::Starting,
            &mut ids,
        );
        panic!("child missed fail point");
    }
    for (mode, exit) in [
        ("locked", 0),
        ("before", 81),
        ("after", 82),
        ("starting", 83),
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
            assert_eq!(s.seq, if mode == "starting" { 5 } else { 4 });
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
            assert_eq!(
                store
                    .events(auth(&alice), &id, s.seq - 1, 2, "request")
                    .unwrap()
                    .events[0]
                    .kind,
                "attempt.unknown"
            );
            store
                .operation(auth(&alice), &"Operation-21".into())
                .unwrap()
        };
        let again = submit(&mut store, &alice, &id, &mut TestIds(60));
        assert_eq!(again.receipt, Some(stored));
        assert!(!again.is_new && again.effects.is_empty() && again.events.is_empty());
        if mode != "before" {
            drop(store);
            assert_eq!(file.open().snapshot(auth(&alice), &id).unwrap().seq, s.seq);
        }
    }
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
    let done = store.snapshot(auth(&bob), &completed).unwrap();
    for _ in 0..2 {
        drop(store);
        store = Store::open(file.path(), Limits::default(), &mut || NOW + 1).unwrap();
        assert_eq!(store.snapshot(auth(&bob), &completed).unwrap(), done);
        let s = store.snapshot(auth(&alice), &dead).unwrap();
        let a = s.attempt.unwrap();
        assert_eq!(s.seq, 7);
        assert_eq!(a.outcome, Some(Outcome::Unknown));
        assert!(a.pending_approval.is_none());
        assert!(s.controller.is_none());
        let page = store.events(auth(&alice), &dead, 5, 3, "r").unwrap();
        assert_eq!(
            page.events
                .iter()
                .map(|e| e.kind.as_str())
                .collect::<Vec<_>>(),
            ["approval.requested", "attempt.unknown"]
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
    for kind in ["empty", "malformed", "foreign", "unknown-table", "newer"] {
        let file = Db::new();
        let path = file.path();
        match kind {
            "empty" => fs::write(&path, []).unwrap(),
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
                        "PRAGMA user_version=2"
                    } else {
                        "CREATE TABLE unrelated(x TEXT)"
                    })
                    .unwrap();
            }
            _ => unreachable!(),
        }
        let before = fs::read(&path).unwrap();
        let result = Store::open(&path, Limits::default(), &mut clock);
        assert!(
            match kind {
                "empty" | "malformed" => matches!(result, Err(Error::MalformedDatabase)),
                "newer" => matches!(result, Err(Error::NewerSchema(2))),
                "unknown-table" => matches!(result, Err(Error::UnknownSchema)),
                _ => matches!(result, Err(Error::ForeignDatabase)),
            },
            "{kind}"
        );
        assert_eq!(fs::read(&path).unwrap(), before);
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
                expected_revision: 4,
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
    assert_eq!(p.high_water, 7);
    assert_eq!(
        p.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
        [3, 4, 5]
    );
    let p2 = store
        .events(auth(&alice), &id, 5, MAX_PAGE_EVENTS, request_id)
        .unwrap();
    assert_eq!(p2.events.iter().map(|e| e.seq).collect::<Vec<_>>(), [6, 7]);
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
        Err(Error::CursorAhead { high_water: 7 })
    ));
    assert!(
        store
            .events(auth(&alice), &id, 7, 1, "r")
            .unwrap()
            .events
            .is_empty()
    );
    store.db.execute_batch("PRAGMA ignore_check_constraints=ON; UPDATE events SET data='{\"event\":[]}' WHERE seq=6").unwrap();
    assert!(matches!(
        store.events(auth(&alice), &id, 5, 1, "r"),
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
    assert!(matches!(
        store.snapshot(auth(&alice), &id),
        Err(Error::WriteUncertain)
    ));
    assert!(matches!(
        store.revoke_grant(auth(&alice), Scope::Session(&id), &mut clock),
        Err(Error::WriteUncertain)
    ));
    drop(store);
    assert_eq!(file.open().snapshot(auth(&alice), &id).unwrap().seq, 2);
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
