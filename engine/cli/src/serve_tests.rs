use std::{fs, sync::mpsc, thread};

use vocs_engine_runner::{
    ExitObservation, ProcessStart, ReadinessFailure, StartError, StartFailure, Termination,
    WorkerIdentity,
};
use vocs_engine_store::Scope;

use super::*;
use crate::supervise::start_failure;

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn an_unproven_runner_cleanup_keeps_the_writer_fenced_after_dispatch_failure() {
    // Inject the runner's public failure report rather than racing a zero-time deadline.
    let root = Scratch(
        std::env::temp_dir().join(format!("vocs-unproven-{}", local::random().ok().unwrap())),
    );
    fs::create_dir(&root.0).unwrap();
    let path = root.0.join("fixture.json");
    fs::write(&path, json!({
        "worker":{"program":std::env::current_exe().unwrap()}, "resources":root.0,
        "harness":{"id":"pi","runtime":"sdk","model":{"provider":"fixture","model":"test"},"sdk":root.0,"profile":root.0},
    }).to_string()).unwrap();
    let mut engine = Engine {
        root: root.0.clone(),
        config: Config::read(&path).ok().unwrap(),
        store: Store::open(root.0.join("fixture.db"), Default::default(), &mut now_ms).unwrap(),
        workers: BTreeMap::new(),
        containment: wire::Readiness::Unknown,
        readiness: readiness::Cache::default(),
        store_unusable: None,
    };
    let grant = Grant::issue("fixture").ok().unwrap();
    let auth = grant.auth();
    engine
        .store
        .add_grant(
            auth,
            Scope::BotCreate,
            core::Access {
                view: true,
                control: true,
                approve: false,
            },
            &mut now_ms,
        )
        .unwrap();
    let intent = |name| core::IntentId::new(name).unwrap();
    let id = engine
        .store
        .create(
            Intent {
                credentials: auth,
                id: &intent("create"),
                canonical: "create",
            },
            NewSession {
                kind: core::SessionKind::Bot,
                workspace: None,
                predecessor: None,
            },
            &mut IdSource,
            &mut now_ms,
        )
        .unwrap()
        .receipt
        .unwrap()
        .session_id;
    let mut admit = |name, command| {
        engine
            .store
            .admit(
                Intent {
                    credentials: auth,
                    id: &intent(name),
                    canonical: name,
                },
                &id,
                command,
                &mut IdSource,
                &mut now_ms,
            )
            .unwrap()
    };
    admit(
        "acquire",
        core::Command::Acquire {
            generation: 0,
            expected_revision: 1,
        },
    );
    let turn = admit(
        "submit",
        core::Command::Submit {
            generation: 1,
            expected_revision: 2,
            input: "fixture".into(),
        },
    );
    let [Effect::Dispatch { attempt, .. }] = turn.effects.as_slice() else {
        panic!("expected one dispatch")
    };
    let writer = engine.store.writer_started(&id, &mut now_ms).unwrap();
    assert!(engine.observe(&id, attempt, Observation::Starting));
    let (commands, _) = mpsc::sync_channel(1);
    let (stop, _) = mpsc::sync_channel(1);
    let (_, output) = mpsc::sync_channel(1);
    engine.closed(
        &id,
        Slot {
            writer,
            kind: core::SessionKind::Bot,
            supervisor: Supervisor {
                commands,
                stop,
                output,
                thread: thread::spawn(|| {}),
            },
            active: Some(Active {
                id: attempt.clone(),
                initial_input: Some("fixture".into()),
                deferred_finish: None,
            }),
            closing: false,
            protocol_fault: false,
        },
        start_failure(StartError::NotReady(Box::new(StartFailure {
            reason: ReadinessFailure::Timeout,
            identity: WorkerIdentity {
                pid: 1,
                start: ProcessStart::WindowsFileTime(1),
            },
            cleanup: ExitObservation {
                status: None,
                tree: Termination::Unproven("fixture tree not observed empty".into()),
                force_requested: true,
            },
            stderr_tail: vec![],
        }))),
    );
    let state = engine.store.snapshot(auth, &id).unwrap();
    assert_eq!(
        state.writer,
        WriterState::Unproven {
            writer,
            reason: "worker termination could not be proven".into()
        }
    );
    assert_eq!(
        state.attempt.unwrap().outcome,
        Some(core::Outcome::Failed {
            reason: "worker readiness timed out".into()
        })
    );
    let events = engine
        .store
        .events(auth, &id, state.seq - 2, 2, "cleanup")
        .unwrap()
        .events;
    assert_eq!(events[0].kind, "attempt.finished");
    assert_eq!(events[1].kind, "writer.stopped");
    assert_eq!(events[1].data["writer"], writer);
    assert_eq!(events[1].data["proven"], false);
}
