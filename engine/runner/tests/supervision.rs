#![cfg(any(windows, target_os = "linux"))]

use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime};
use vocs_engine_protocol::worker::{EngineMessage, Finish, Start, WorkerMessage, decode_engine};
use vocs_engine_protocol::{Decision, ErrorCode, Object, TurnInput};
use vocs_engine_runner::{
    Limits, Observation, OutputEnd, ReadinessFailure, SendError, StartError, Termination, Worker,
    WorkerSpec,
};

const RECEIVE: Duration = Duration::from_secs(3);

fn limits() -> Limits {
    Limits {
        start_timeout: RECEIVE,
        stop_grace: Duration::from_millis(100),
        exit_grace: Duration::from_millis(400),
        termination_grace: Duration::from_secs(2),
        stderr_bytes: 15,
        ..Limits::default()
    }
}

fn start(spec: WorkerSpec, limits: Limits) -> Result<Worker, StartError> {
    let EngineMessage::Start(start) = decode_engine(include_bytes!(
        "../../protocol/tests/golden/worker/01-start.json"
    ))
    .unwrap() else {
        panic!("expected a start fixture")
    };
    let start: Start = *start;
    Worker::start(spec, start, limits)
}

fn spec(script: &str) -> WorkerSpec {
    let program = PathBuf::from(env!("CARGO_BIN_EXE_vocs-fixture-worker"));
    WorkerSpec {
        cwd: program.parent().unwrap().into(),
        program,
        args: vec![script.into()],
        env: vec![],
    }
}

fn ready(spec: WorkerSpec, limits: Limits) -> Worker {
    let mut worker = start(spec, limits).unwrap();
    assert!(matches!(
        worker.recv(RECEIVE),
        Some(Observation::Message(WorkerMessage::Ready { .. }))
    ));
    assert_ne!(worker.identity().pid, 0);
    match &worker.identity().start {
        vocs_engine_runner::ProcessStart::WindowsFileTime(ticks) => assert_ne!(*ticks, 0),
        vocs_engine_runner::ProcessStart::LinuxBootTicks { boot_id, ticks } => {
            assert!(!boot_id.is_empty());
            assert_ne!(*ticks, 0);
        }
    }
    worker
}

fn turn(worker: &mut Worker) {
    worker
        .send(&EngineMessage::Turn {
            attempt_id: "attempt-1".into(),
            input: TurnInput {
                text: "offline test".into(),
            },
        })
        .unwrap();
    assert_eq!(event(worker)["phase"], "running");
}

fn event(worker: &mut Worker) -> Object {
    match worker.recv(RECEIVE) {
        Some(Observation::Message(WorkerMessage::Event { event })) => event,
        other => panic!("expected an event, got {other:?}"),
    }
}

#[test]
fn normal_turn_carries_ordered_events_and_one_approval_and_finish() {
    let mut worker = ready(spec("normal"), limits());
    turn(&mut worker);
    let Some(Observation::Message(WorkerMessage::ApprovalRequested { handle, request })) =
        worker.recv(RECEIVE)
    else {
        panic!("expected approval")
    };
    assert_eq!(handle, "fixture-approval");
    assert_eq!(request["kind"], "file_change");
    assert_eq!(
        worker.send(&EngineMessage::Turn {
            attempt_id: "too-soon".into(),
            input: TurnInput {
                text: "offline test".into()
            },
        }),
        Err(SendError::AttemptInProgress)
    );
    worker
        .send(&EngineMessage::ApprovalDecision {
            handle,
            outcome: Decision::AllowOnce,
        })
        .unwrap();
    assert_eq!(event(&mut worker)["decision"], "allow_once");
    assert_eq!(
        worker.recv(RECEIVE),
        Some(Observation::Message(WorkerMessage::TurnFinished {
            attempt_id: "attempt-1".into(),
            outcome: Finish::Completed,
            reason: None,
        }))
    );
    let report = worker.stop(|observation| {
        assert_eq!(observation, Observation::OutputEnded(OutputEnd::Eof));
    });
    assert_eq!(report.outcome.unwrap().outcome, Finish::Completed);
    assert_eq!(report.stderr_tail, b"diagnostic-tail");
    assert!(report.exit.status.unwrap().success());
    assert_eq!(report.exit.tree, Termination::Proven);
}

#[test]
fn graceful_stop_observes_a_cancelled_outcome_and_exit() {
    let mut worker = ready(spec("graceful"), limits());
    turn(&mut worker);
    let report = worker.stop(|_| {});
    assert_eq!(report.stop_queued, Ok(()));
    assert_eq!(report.outcome.unwrap().outcome, Finish::Cancelled);
    assert!(report.exit.status.unwrap().success());
    assert_eq!(report.exit.tree, Termination::Proven);
}

#[test]
fn ignored_stop_escalates_without_inventing_an_outcome() {
    let mut worker = ready(spec("ignore-stop"), limits());
    turn(&mut worker);
    let report = worker.stop(|_| {});
    assert_eq!(report.stop_queued, Ok(()));
    assert!(report.outcome.is_none());
    assert!(report.exit.force_requested);
    assert!(!report.exit.status.unwrap().success());
    assert_eq!(report.exit.tree, Termination::Proven);
}

#[test]
fn late_completion_wins_without_erasing_stop_request() {
    let mut worker = ready(
        spec("late"),
        Limits {
            stop_grace: Duration::from_millis(35),
            ..limits()
        },
    );
    turn(&mut worker);
    let before = SystemTime::now();
    let report = worker.stop(|_| {});
    assert!(report.requested_at >= before && report.requested_at <= SystemTime::now());
    assert_eq!(report.stop_queued, Ok(()));
    assert_eq!(report.outcome.unwrap().outcome, Finish::Completed);
    assert!(report.exit.status.unwrap().success());
    assert_eq!(report.exit.tree, Termination::Proven);
}

#[test]
fn abrupt_exit_is_a_distinct_observation() {
    let mut worker = ready(spec("abrupt"), limits());
    turn(&mut worker);
    assert_eq!(
        worker.recv(RECEIVE),
        Some(Observation::OutputEnded(OutputEnd::Eof))
    );
    assert_eq!(worker.recv(RECEIVE), None);
    let report = worker.stop(|_| {});
    assert_eq!(report.exit.status.unwrap().code(), Some(23));
    assert!(report.outcome.is_none());
}

#[test]
fn garbage_is_a_distinct_observation() {
    let mut worker = ready(spec("garbage"), limits());
    turn(&mut worker);
    assert_eq!(
        worker.recv(RECEIVE),
        Some(Observation::OutputEnded(OutputEnd::Protocol(
            ErrorCode::InvalidRequest
        )))
    );
    assert_eq!(worker.stop(|_| {}).exit.tree, Termination::Proven);
}

#[test]
fn oversized_unterminated_line_is_a_distinct_observation() {
    let mut worker = ready(spec("oversized"), limits());
    turn(&mut worker);
    assert_eq!(
        worker.recv(RECEIVE),
        Some(Observation::OutputEnded(OutputEnd::Oversized))
    );
    assert_eq!(worker.stop(|_| {}).exit.tree, Termination::Proven);
}

#[test]
fn descendant_outlives_the_leader_but_not_the_tree_stop() {
    let mut worker = ready(spec("descendant"), limits());
    turn(&mut worker);
    let pid = event(&mut worker)["descendant_pid"].as_u64().unwrap() as u32;
    assert_eq!(process_state(pid), ProcessState::Live);
    let report = worker.stop(|_| {});
    assert_eq!(report.outcome.unwrap().outcome, Finish::Cancelled);
    assert!(report.exit.status.unwrap().success());
    assert!(report.exit.force_requested);
    match process_state(pid) {
        ProcessState::Gone => assert_eq!(report.exit.tree, Termination::Proven),
        // Linux's PID 1 may not reap a dead orphan. A group with a zombie is not
        // observed absent by kill(0), so it must not be reported as proven.
        #[cfg(target_os = "linux")]
        ProcessState::Zombie => assert!(matches!(report.exit.tree, Termination::Unproven(_))),
        ProcessState::Live => panic!("fixture descendant still alive"),
    }
}

#[test]
fn contains_only_the_environment_listed_in_the_spec() {
    let mut config = spec("env");
    config.env = vec![
        ("VOCS_FIXTURE_SAMPLE".into(), "value".into()),
        ("VOCS_FIXTURE_OTHER".into(), "unused".into()),
    ];
    let mut worker = ready(config, limits());
    turn(&mut worker);
    let env = event(&mut worker);
    assert_eq!(
        env["names"],
        serde_json::json!(["VOCS_FIXTURE_OTHER", "VOCS_FIXTURE_SAMPLE"])
    );
    assert_eq!(env["sample"], "value");
    let report = worker.stop(|_| {});
    assert_eq!(report.outcome.unwrap().outcome, Finish::Completed);
    assert_eq!(report.exit.tree, Termination::Proven);
}

#[test]
fn ready_timeout_terminates_and_observes_the_worker() {
    let Err(StartError::NotReady(failure)) = start(
        spec("no-ready"),
        Limits {
            start_timeout: Duration::from_millis(200),
            ..limits()
        },
    ) else {
        panic!("expected startup failure")
    };
    assert!(matches!(failure.reason, ReadinessFailure::Timeout));
    assert!(failure.cleanup.force_requested);
    assert!(!failure.cleanup.status.unwrap().success());
    assert_eq!(failure.cleanup.tree, Termination::Proven);
    assert_eq!(process_state(failure.identity.pid), ProcessState::Gone);
}

#[test]
fn blocked_stdin_cannot_block_stop_or_grow_the_queue() {
    let mut worker = ready(
        spec("blocked-input"),
        Limits {
            outbound_messages: 1,
            ..limits()
        },
    );
    let big = EngineMessage::ApprovalDecision {
        handle: "x".repeat(1024 * 1024),
        outcome: Decision::Deny,
    };
    assert!((0..5).any(|_| worker.send(&big) == Err(SendError::QueueFull)));
    let before = Instant::now();
    let report = worker.stop(|_| {});
    assert!(before.elapsed() < RECEIVE);
    assert_eq!(report.stop_queued, Ok(()));
    assert!(report.outcome.is_none());
    assert!(report.exit.force_requested);
    assert_eq!(report.exit.tree, Termination::Proven);
}

#[derive(Debug, PartialEq, Eq)]
enum ProcessState {
    Gone,
    Live,
    #[cfg(target_os = "linux")]
    Zombie,
}

#[cfg(windows)]
fn process_state(pid: u32) -> ProcessState {
    let result = std::process::Command::new("tasklist.exe")
        .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
        .output()
        .unwrap();
    assert!(result.status.success());
    if String::from_utf8_lossy(&result.stdout)
        .lines()
        .any(|line| line.split(',').nth(1) == Some(&format!("\"{pid}\"")))
    {
        ProcessState::Live
    } else {
        ProcessState::Gone
    }
}

#[cfg(target_os = "linux")]
fn process_state(pid: u32) -> ProcessState {
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => match stat.rsplit_once(')').unwrap().1.split_whitespace().next() {
            Some("Z" | "X") => ProcessState::Zombie,
            _ => ProcessState::Live,
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => ProcessState::Gone,
        Err(error) => panic!("could not inspect fixture process: {error}"),
    }
}
