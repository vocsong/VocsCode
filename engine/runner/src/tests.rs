use super::*;

fn child_without_output() -> (Worker, SyncSender<WorkerMessage>) {
    // A real leader and containment handle, with no inherited protocol stream.
    let (child, tree, start) = platform::spawn(
        Command::new(std::env::current_exe().unwrap())
            .arg("--list")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null()),
    )
    .unwrap();
    let limits = Limits {
        stop_grace: Duration::ZERO,
        // An upper bound for the leader's own exit, which the slowest machine must still meet.
        exit_grace: Duration::from_secs(60),
        termination_grace: Duration::from_millis(150),
        ..Limits::default()
    };
    let (worker, input, output) = Worker::attach(child, tree, start, limits, 2);
    drop(input);
    (worker, output)
}

#[test]
fn empty_tree_with_held_stdout_is_unproven_and_reader_is_joined() {
    let (mut worker, output) = child_without_output();
    let (reader, writer) = io::pipe().unwrap();
    #[cfg(target_os = "linux")]
    rustix::fs::fcntl_setfl(&reader, rustix::fs::OFlags::NONBLOCK).unwrap();
    worker.start_stdout(reader, output).unwrap();
    let report = worker.stop(SystemTime::UNIX_EPOCH, |_| {});
    assert!(report.exit.status.unwrap().success());
    assert!(worker.tree.empty().unwrap());
    assert!(
        matches!(report.exit.tree, Termination::Unproven(reason) if reason.contains("stdout EOF not observed") && reason.contains("stdout reader still open"))
    );
    assert!(worker.io_threads.is_empty());
    drop(writer);
}

#[test]
fn exited_leader_does_not_prove_a_tree_still_observed_nonempty() {
    let (mut worker, output) = child_without_output();
    let (reader, writer) = io::pipe().unwrap();
    drop(writer);
    worker.start_stdout(reader, output).unwrap();
    worker.observed_empty = Some(false);
    let report = worker.stop(SystemTime::UNIX_EPOCH, |_| {});
    assert!(report.exit.status.unwrap().success());
    assert_eq!(report.output_end, Some(OutputEnd::Eof));
    assert!(
        matches!(report.exit.tree, Termination::Unproven(reason) if reason.contains("process tree not observed empty"))
    );
}

#[test]
fn failed_writer_takes_precedence_over_a_full_command_queue() {
    let (mut worker, _) = child_without_output();
    worker
        .queued_commands
        .store(worker.limits.outbound_messages, Ordering::Relaxed);
    *worker.input_error.lock().unwrap() = Some("broken pipe".into());
    assert_eq!(
        worker.send(&EngineMessage::ApprovalDecision {
            handle: "fixture".into(),
            outcome: vocs_engine_protocol::Decision::Deny,
        }),
        Err(SendError::InputClosed)
    );
}

#[test]
fn containment_unavailable_is_returned_without_dispatching() {
    let EngineMessage::Start(start) = vocs_engine_protocol::worker::decode_engine(include_bytes!(
        "../../protocol/tests/golden/worker/01-start.json"
    ))
    .unwrap() else {
        panic!("expected start fixture")
    };
    let spec = WorkerSpec {
        program: std::env::current_exe().unwrap(),
        cwd: std::env::current_dir().unwrap(),
        args: vec![],
        env: vec![],
    };
    let result = Worker::start_using(spec, *start, Limits::default(), |_| {
        Err(StartError::unavailable(
            "test target cannot contain a worker",
        ))
    });
    assert!(
        matches!(result, Err(StartError::Containment(Containment::Unavailable(reason))) if reason == "test target cannot contain a worker")
    );
}
