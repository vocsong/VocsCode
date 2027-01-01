#![cfg(any(windows, target_os = "linux"))]

use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime};
use vocs_engine_protocol::worker::{
    EngineMessage, Finish, RouteName, RouteProbe, Start, WorkerMessage, decode_engine,
};
use vocs_engine_protocol::{Decision, ErrorCode, Object, TurnInput};
use vocs_engine_runner::{
    Limits, Observation, OutputEnd, ProbeFailure, ProcessStart, ReadinessFailure, SendError,
    StartError, Termination, Worker, WorkerIdentity, WorkerSpec, probe,
};

/// The upper limit for something that must happen. Reaching it is a failure, so it is far above
/// what a loaded machine needs and far below `fixture::HANG`, which a blocked runner would wait for.
const RECEIVE: Duration = Duration::from_secs(60);

/// For workers that cooperate: every wait ends at the event, never at these limits.
fn limits() -> Limits {
    Limits {
        start_timeout: RECEIVE,
        stop_grace: RECEIVE,
        exit_grace: RECEIVE,
        // Shorter: a Linux host whose PID 1 leaves a zombie always uses all of it.
        termination_grace: Duration::from_secs(20),
        stderr_bytes: 15,
        ..Limits::default()
    }
}

/// For workers that never cooperate: these graces are meant to run out and force the stop.
fn short_graces() -> Limits {
    Limits {
        stop_grace: Duration::from_millis(100),
        exit_grace: Duration::from_millis(400),
        ..limits()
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
    assert_eq!(event(worker)["status"], "running");
}

fn event(worker: &mut Worker) -> Object {
    match worker.recv(RECEIVE) {
        Some(Observation::Message(WorkerMessage::Event { event })) => event,
        other => panic!("expected an event, got {other:?}"),
    }
}

fn log_payload(worker: &mut Worker) -> serde_json::Value {
    let event = event(worker);
    assert_eq!(event["type"], "log");
    serde_json::from_str(event["message"].as_str().unwrap()).unwrap()
}

fn routes() -> Vec<RouteProbe> {
    [RouteName::Antigravity, RouteName::ClaudeCode]
        .into_iter()
        .map(|route| RouteProbe {
            route,
            binary: None,
        })
        .collect()
}

#[test]
fn probe_observes_one_ordered_reply_eof_and_clean_exit() {
    let mut spec = spec("doctor");
    spec.env = vec![("VOCS_FIXTURE_SAMPLE".into(), "explicit probe env".into())];
    let report = probe(spec, routes(), RECEIVE, limits()).unwrap();
    let result = report.result.unwrap();
    assert_eq!(
        result.iter().map(|row| row.route).collect::<Vec<_>>(),
        [RouteName::Antigravity, RouteName::ClaudeCode]
    );
    assert_eq!(
        result[0].status,
        vocs_engine_protocol::Readiness::SignInNeeded
    );
    assert_eq!(
        result[1].auth,
        Some(vocs_engine_protocol::worker::RouteAuth::ApiKey)
    );
    assert!(
        result[0]
            .detail
            .as_deref()
            .unwrap()
            .ends_with("explicit probe env")
    );
    assert_eq!(report.output_end, Some(OutputEnd::Eof));
    assert!(report.exit.status.unwrap().success());
    assert!(!report.exit.force_requested);
    assert_eq!(report.exit.tree, Termination::Proven);
    assert_eq!(process_state(&report.identity), ProcessState::Gone);
}

#[test]
fn probe_timeout_ends_the_tree_and_reports_observed_cleanup() {
    struct Scratch(PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    // The deadline runs from launch, and it only tests the tree once the fixture has started its
    // descendant. If a loaded machine was slower than that, give the next probe a longer deadline.
    // Every probe must time out and clean up, whichever deadline it had.
    let (report, pid) = [5, 20, 60]
        .into_iter()
        .map(Duration::from_secs)
        .find_map(|deadline| {
            let dir = Scratch(std::env::temp_dir().join(format!(
                "vocs-probe-{}-{}",
                std::process::id(),
                SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos()
            )));
            std::fs::create_dir(&dir.0).unwrap();
            let mut spec = spec("doctor-timeout");
            spec.cwd.clone_from(&dir.0);
            let before = Instant::now();
            let report = probe(spec, routes(), deadline, limits()).unwrap();
            let elapsed = before.elapsed();
            assert!(elapsed >= deadline, "{elapsed:?}");
            // Far less than the fixture's own life: the deadline ended it, not its exit.
            assert!(elapsed < deadline + RECEIVE, "{elapsed:?}");
            assert_eq!(report.result, Err(ProbeFailure::Timeout));
            assert!(report.exit.force_requested);
            assert!(!report.exit.status.unwrap().success());
            assert_eq!(process_state(&report.identity), ProcessState::Gone);
            let pid = std::fs::read_to_string(dir.0.join("descendant.pid")).ok()?;
            Some((report, pid.parse().unwrap()))
        })
        .expect("the fixture started its descendant before the longest deadline");
    match probe_process(pid) {
        None => {
            if cfg!(windows) {
                assert_eq!(report.exit.tree, Termination::Proven);
            }
        }
        #[cfg(target_os = "linux")]
        Some((_, ProcessState::Zombie)) => {
            assert!(matches!(report.exit.tree, Termination::Unproven(_)))
        }
        Some(other) => panic!("probe left a live descendant: {other:?}"),
    }
}

#[test]
fn probe_refuses_wrong_extra_or_reordered_replies_and_unclean_exit() {
    for (mode, expected) in [
        ("doctor-wrong-type", ProbeFailure::WrongReply),
        ("doctor-extra", ProbeFailure::WrongReply),
        ("doctor-swapped", ProbeFailure::WrongReply),
        ("doctor-nonzero", ProbeFailure::UncleanExit),
        ("doctor-no-exit", ProbeFailure::Timeout),
    ] {
        let wait = if mode == "doctor-no-exit" {
            Duration::from_secs(5)
        } else {
            RECEIVE
        };
        let report = probe(spec(mode), routes(), wait, limits()).unwrap();
        assert_eq!(report.result, Err(expected), "{mode}");
        assert!(report.exit.status.is_some(), "{mode}");
        assert_eq!(report.exit.tree, Termination::Proven, "{mode}");
        if mode == "doctor-no-exit" {
            assert!(report.exit.force_requested, "{mode}");
        }
        // On bad output the leader may already be exiting or need escalation. Both are valid.
    }
}

#[test]
fn startup_observations_precede_ready_and_normal_delivery() {
    let script = r#"{"startup":[
        {"type":"event","event":{"type":"log","message":"first"}},
        {"type":"native_ref","ref":{"fixture":"private"}},
        {"type":"event","event":{"type":"log","message":"last"}}
    ],"turns":[{"events":[]}]}"#;
    let mut worker = start(
        spec(script),
        Limits {
            inbound_messages: 3,
            ..limits()
        },
    )
    .unwrap();
    assert_eq!(event(&mut worker)["message"], "first");
    let Some(Observation::Message(WorkerMessage::NativeRef { reference })) = worker.recv(RECEIVE)
    else {
        panic!("expected the startup reference between the two events");
    };
    assert_eq!(reference["fixture"], "private");
    assert_eq!(event(&mut worker)["message"], "last");
    assert!(matches!(
        worker.recv(RECEIVE),
        Some(Observation::Message(WorkerMessage::Ready { .. }))
    ));
    turn(&mut worker);
    assert!(matches!(
        worker.recv(RECEIVE),
        Some(Observation::Message(WorkerMessage::TurnFinished {
            outcome: Finish::Completed,
            ..
        }))
    ));
}

#[test]
fn approval_and_finish_are_rejected_even_after_legal_startup_output() {
    for invalid in [
        WorkerMessage::ApprovalRequested {
            handle: "too-early".into(),
            request: Object::new(),
        },
        WorkerMessage::TurnFinished {
            attempt_id: "too-early".into(),
            outcome: Finish::Completed,
            reason: None,
        },
    ] {
        let script = serde_json::json!({
            "startup": [{"type":"event","event":{"type":"status","status":"idle"}}, invalid],
            "turns": []
        });
        let Err(StartError::NotReady(failure)) = start(spec(&script.to_string()), limits()) else {
            panic!("expected the premature turn message to fail startup");
        };
        assert!(matches!(
            failure.reason,
            ReadinessFailure::BeforeReady(Observation::Message(message)) if message == invalid
        ));
        assert_eq!(failure.cleanup.tree, Termination::Proven);
    }
}

#[test]
fn startup_flood_fails_even_if_a_ready_line_follows() {
    let script = r#"{"startup":[
        {"type":"event","event":{"type":"status","status":"idle"}},
        {"type":"event","event":{"type":"status","status":"idle"}}
    ],"turns":[]}"#;
    let Err(StartError::NotReady(failure)) = start(
        spec(script),
        Limits {
            inbound_messages: 1,
            ..limits()
        },
    ) else {
        panic!("expected the startup output to exceed capacity");
    };
    assert!(matches!(failure.reason, ReadinessFailure::StartupLimit));
    assert_eq!(failure.cleanup.tree, Termination::Proven);
}

#[test]
fn stop_closes_stdin_after_an_idle_stop_is_ignored() {
    let mut worker = ready(spec("eof-marker"), limits());
    let mut marker = false;
    let report = worker.stop(SystemTime::UNIX_EPOCH, |observation| {
        if let Observation::Message(WorkerMessage::Event { event }) = observation {
            marker = event["message"] == "fixture stdin closed";
        }
    });
    assert!(
        marker,
        "worker did not observe stdin closing before escalation"
    );
    assert!(!report.exit.force_requested);
    assert!(report.exit.status.unwrap().success());
    assert_eq!(report.exit.tree, Termination::Proven);
}

#[test]
fn slow_consumer_receives_the_entire_burst_in_order() {
    let mut worker = ready(
        spec("burst:12"),
        Limits {
            inbound_messages: 2,
            ..limits()
        },
    );
    turn(&mut worker);
    std::thread::sleep(Duration::from_millis(100));
    for index in 0..12 {
        assert_eq!(event(&mut worker)["textDelta"], index.to_string());
    }
    assert!(matches!(
        worker.recv(RECEIVE),
        Some(Observation::Message(WorkerMessage::TurnFinished {
            outcome: Finish::Completed,
            ..
        }))
    ));
}

#[test]
fn idle_worker_ignores_stop_and_exits_only_after_stdin_closes() {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    let spec = spec("eof-marker");
    let mut child = Command::new(spec.program)
        .args(spec.args)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    input
        .write_all(include_bytes!(
            "../../protocol/tests/golden/worker/01-start.json"
        ))
        .unwrap();
    let mut line = Vec::new();
    output.read_until(b'\n', &mut line).unwrap();
    let sent = input.write_all(b"{\"v\":1,\"type\":\"stop\"}\n");
    drop(input);
    let status = child.wait().unwrap();
    assert!(sent.is_ok());
    // The fixture reports receipt of EOF in this script, independently of runner cleanup.
    line.clear();
    output.read_until(b'\n', &mut line).unwrap();
    assert!(status.success());
    assert!(
        String::from_utf8_lossy(&line).contains("fixture stdin closed"),
        "missing EOF marker"
    );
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
    assert_eq!(handle, "fixture-approval-attempt-1");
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
    assert_eq!(event(&mut worker)["message"], "allow_once");
    assert_eq!(
        worker.recv(RECEIVE),
        Some(Observation::Message(WorkerMessage::TurnFinished {
            attempt_id: "attempt-1".into(),
            outcome: Finish::Completed,
            reason: None,
        }))
    );
    let report = worker.stop(SystemTime::UNIX_EPOCH, |observation| {
        assert_eq!(observation, Observation::OutputEnded(OutputEnd::Eof));
    });
    assert_eq!(report.outcome.unwrap().outcome, Finish::Completed);
    assert_eq!(report.stderr_tail, b"diagnostic-tail");
    assert!(!report.exit.force_requested);
    assert!(report.exit.status.unwrap().success());
    assert_eq!(report.exit.tree, Termination::Proven);
}

#[test]
fn graceful_stop_observes_a_cancelled_outcome_and_exit() {
    let mut worker = ready(spec("graceful"), limits());
    turn(&mut worker);
    let report = worker.stop(SystemTime::UNIX_EPOCH, |_| {});
    assert!(!report.exit.force_requested);
    assert_eq!(report.stop_queued, Ok(()));
    assert_eq!(report.outcome.unwrap().outcome, Finish::Cancelled);
    assert!(report.exit.status.unwrap().success());
    assert_eq!(report.exit.tree, Termination::Proven);
}

#[test]
fn ignored_stop_escalates_without_inventing_an_outcome() {
    let mut worker = ready(spec("ignore-stop"), short_graces());
    turn(&mut worker);
    let report = worker.stop(SystemTime::UNIX_EPOCH, |_| {});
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
    let requested_at = SystemTime::UNIX_EPOCH + Duration::from_secs(123);
    let report = worker.stop(requested_at, |_| {});
    assert_eq!(report.requested_at, requested_at);
    assert!(!report.exit.force_requested);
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
    let started = Instant::now();
    let exit = loop {
        if let Some(exit) = worker.observe_exit(|_| {}).unwrap() {
            break exit;
        }
        assert!(started.elapsed() < RECEIVE);
        std::thread::sleep(Duration::from_millis(10));
    };
    assert_eq!(exit.status.unwrap().code(), Some(23));
    assert_eq!(exit.tree, Termination::Proven);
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
    assert_eq!(
        worker.stop(SystemTime::UNIX_EPOCH, |_| {}).exit.tree,
        Termination::Proven
    );
}

#[test]
fn oversized_unterminated_line_is_a_distinct_observation() {
    let mut worker = ready(spec("oversized"), limits());
    turn(&mut worker);
    assert_eq!(
        worker.recv(RECEIVE),
        Some(Observation::OutputEnded(OutputEnd::Oversized))
    );
    assert_eq!(
        worker.stop(SystemTime::UNIX_EPOCH, |_| {}).exit.tree,
        Termination::Proven
    );
}

#[test]
fn descendant_outlives_the_leader_but_not_the_tree_stop() {
    let mut worker = ready(spec("descendant"), limits());
    turn(&mut worker);
    let pid = log_payload(&mut worker)["descendant_pid"].as_u64().unwrap() as u32;
    let (start, state) = probe_process(pid).expect("live fixture descendant");
    assert_eq!(state, ProcessState::Live);
    let descendant = WorkerIdentity { pid, start };
    let report = worker.stop(SystemTime::UNIX_EPOCH, |_| {});
    assert_eq!(report.outcome.unwrap().outcome, Finish::Cancelled);
    assert!(report.exit.status.unwrap().success());
    assert!(report.exit.force_requested);
    match process_state(&descendant) {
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
    let env = log_payload(&mut worker);
    assert_eq!(
        env["names"],
        serde_json::json!(["VOCS_FIXTURE_OTHER", "VOCS_FIXTURE_SAMPLE"])
    );
    assert_eq!(env["sample"], "value");
    let report = worker.stop(SystemTime::UNIX_EPOCH, |_| {});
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
    assert_eq!(process_state(&failure.identity), ProcessState::Gone);
}

#[test]
fn blocked_stdin_cannot_block_stop_or_grow_the_queue() {
    let mut worker = ready(
        spec("blocked-input"),
        Limits {
            outbound_messages: 1,
            ..short_graces()
        },
    );
    let big = EngineMessage::ApprovalDecision {
        handle: "x".repeat(1024 * 1024),
        outcome: Decision::Deny,
    };
    assert!((0..5).any(|_| worker.send(&big) == Err(SendError::QueueFull)));
    let before = Instant::now();
    let report = worker.stop(SystemTime::UNIX_EPOCH, |_| {});
    // A stop that waited for the blocked write would last as long as the fixture (`HANG`).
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

fn process_state(identity: &WorkerIdentity) -> ProcessState {
    match probe_process(identity.pid) {
        Some((start, state)) if start == identity.start => state,
        _ => ProcessState::Gone,
    }
}

#[test]
fn recorded_start_time_matches_the_operating_system() {
    let worker = ready(spec("graceful"), limits());
    let (start, state) = probe_process(worker.identity().pid).expect("live worker");
    assert_eq!(state, ProcessState::Live);
    assert_eq!(start, worker.identity().start);
}

#[cfg(windows)]
fn probe_process(pid: u32) -> Option<(ProcessStart, ProcessState)> {
    // A process that is exiting can still be listed with no readable start time. Wait briefly for it
    // to disappear; a listed process whose start time stays unreadable is never reported as gone.
    for _ in 0..40 {
        let result = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &format!(
                "$ErrorActionPreference = \"Stop\"; $p = Get-Process | Where-Object Id -eq {pid}; if ($p) {{ if ($p.StartTime) {{ $p.StartTime.ToUniversalTime().ToFileTimeUtc() }} else {{ 'NOSTART' }} }}; exit 0"
            )]).output().unwrap();
        assert!(
            result.status.success(),
            "process probe: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        match std::str::from_utf8(&result.stdout).unwrap().trim() {
            "" => return None,
            "NOSTART" => std::thread::sleep(Duration::from_millis(50)),
            text => {
                return Some((
                    ProcessStart::WindowsFileTime(text.parse().unwrap()),
                    ProcessState::Live,
                ));
            }
        }
    }
    panic!("process {pid} is listed but its start time cannot be read")
}

#[cfg(target_os = "linux")]
fn probe_process(pid: u32) -> Option<(ProcessStart, ProcessState)> {
    let stat = match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(error) => panic!("could not inspect fixture process: {error}"),
    };
    let mut fields = stat.rsplit_once(')').unwrap().1.split_whitespace();
    let state = match fields.next() {
        Some("Z" | "X") => ProcessState::Zombie,
        _ => ProcessState::Live,
    };
    let ticks = fields.nth(18).unwrap().parse().unwrap();
    let boot_id = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").unwrap();
    Some((
        ProcessStart::LinuxBootTicks {
            boot_id: boot_id.trim().into(),
            ticks,
        },
        state,
    ))
}

#[test]
fn command_line_script_can_deny_then_run_a_second_turn() {
    let mut worker = ready(
        spec(
            r#"{"turns":[{"events":[],"decision":"deny"},{"events":[{"type":"log","level":"info","message":"second turn"}]}]}"#,
        ),
        limits(),
    );
    turn(&mut worker);
    let Some(Observation::Message(WorkerMessage::ApprovalRequested { handle, .. })) =
        worker.recv(RECEIVE)
    else {
        panic!("expected approval")
    };
    worker
        .send(&EngineMessage::ApprovalDecision {
            handle,
            outcome: Decision::Deny,
        })
        .unwrap();
    assert_eq!(event(&mut worker)["message"], "deny");
    assert!(matches!(
        worker.recv(RECEIVE),
        Some(Observation::Message(WorkerMessage::TurnFinished {
            outcome: Finish::Completed,
            ..
        }))
    ));
    worker
        .send(&EngineMessage::Turn {
            attempt_id: "second".into(),
            input: TurnInput {
                text: "again".into(),
            },
        })
        .unwrap();
    assert_eq!(event(&mut worker)["status"], "running");
    assert_eq!(event(&mut worker)["message"], "second turn");
    assert!(
        matches!(worker.recv(RECEIVE), Some(Observation::Message(WorkerMessage::TurnFinished { attempt_id, outcome: Finish::Completed, .. })) if attempt_id == "second")
    );
}

#[test]
fn fixture_answers_a_protocol_error_with_one_fatal_line_and_nonzero_exit() {
    use std::io::Write;
    use std::process::{Command, Stdio};
    let spec = spec("normal");
    let mut child = Command::new(spec.program)
        .args(spec.args)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(b"invalid NDJSON\n")
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(!output.status.success());
    assert!(matches!(
        vocs_engine_protocol::worker::decode_worker(&output.stdout),
        Ok(WorkerMessage::Fatal {
            code: vocs_engine_protocol::worker::FatalCode::InvalidMessage,
            ..
        })
    ));
}
