//! Each runner handle has one owner. Disk commits stay on the engine thread.
use std::io;
use std::sync::mpsc::{self, Receiver, SyncSender, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime};

use vocs_engine_protocol::{
    ErrorCode,
    worker::{EngineMessage, Start, WorkerMessage},
};
use vocs_engine_runner::{
    Limits, Observation, OutputEnd, ReadinessFailure, StartError, Termination, Worker, WorkerSpec,
};

const STEP: Duration = Duration::from_millis(10);

pub struct Supervisor {
    pub commands: SyncSender<EngineMessage>,
    pub stop: SyncSender<SystemTime>,
    pub output: Receiver<Notice>,
    pub thread: JoinHandle<()>,
}

pub enum Notice {
    Ready(Vec<WorkerMessage>),
    Message(WorkerMessage),
    ProtocolFault(&'static str),
    Closed(Closed),
}

pub struct Closed {
    pub startup_failure: Option<&'static str>,
    pub containment_unavailable: bool,
    pub proven: bool,
    pub reason: &'static str,
    pub evidence: Evidence,
}

#[derive(Default)]
pub struct Evidence {
    pub messages: Vec<WorkerMessage>,
    pub overflow: bool,
    pub fault: Option<&'static str>,
    finish: Option<WorkerMessage>,
}

impl Evidence {
    // Runner cleanup callbacks must not wait for disk or for a free channel slot.
    // Keep a bounded prefix and reserve a slot for a terminal observation.
    fn collect(&mut self, observation: Observation) {
        match observation {
            Observation::Message(WorkerMessage::Fatal { .. }) => {
                self.fault = Some("worker reported fatal during a turn")
            }
            Observation::Message(message) if self.fault.is_none() => {
                if self.messages.len() < 4 {
                    self.messages.push(message);
                } else {
                    self.overflow = true;
                    if matches!(message, WorkerMessage::TurnFinished { .. })
                        && self.finish.is_none()
                    {
                        self.finish = Some(message);
                    }
                }
            }
            Observation::OutputEnded(end) => {
                self.fault = self.fault.or_else(|| protocol_fault(&end));
            }
            _ => (),
        }
    }

    pub fn take(&mut self) -> impl Iterator<Item = WorkerMessage> {
        std::mem::take(&mut self.messages)
            .into_iter()
            .chain(self.finish.take())
    }
}

impl Supervisor {
    pub fn spawn(spec: WorkerSpec, start: Start, limits: Limits) -> io::Result<Self> {
        let (commands, input) = mpsc::sync_channel(2);
        let (stop, stopping) = mpsc::sync_channel(1);
        let (send, output) = mpsc::sync_channel(2);
        let thread = thread::Builder::new()
            .name("engine-session-worker".into())
            .spawn(move || {
                let closed = run(spec, start, limits, &input, &stopping, &send);
                let _ = send.send(Notice::Closed(closed));
            })?;
        Ok(Self {
            commands,
            stop,
            output,
            thread,
        })
    }
}

fn run(
    spec: WorkerSpec,
    start: Start,
    limits: Limits,
    input: &Receiver<EngineMessage>,
    stopping: &Receiver<SystemTime>,
    output: &SyncSender<Notice>,
) -> Closed {
    let expected_id = start.harness.id.name();
    let expected_runtime = match start.harness.runtime {
        vocs_engine_protocol::worker::Runtime::Sdk => "sdk",
        vocs_engine_protocol::worker::Runtime::Cli => "cli",
    };
    let mut worker = match Worker::start(spec, start, limits) {
        Ok(worker) => worker,
        Err(error) => return start_failure(error),
    };
    let mut startup = Vec::new();
    loop {
        match worker.recv(Duration::ZERO) {
            Some(Observation::Message(
                message @ (WorkerMessage::Event { .. } | WorkerMessage::NativeRef { .. }),
            )) => {
                startup.push(message);
            }
            Some(Observation::Message(WorkerMessage::Ready { adapter, .. }))
                if adapter.id == expected_id && adapter.runtime == expected_runtime =>
            {
                break;
            }
            _ => {
                return fail_protocol(
                    &mut worker,
                    stopping,
                    output,
                    "worker protocol violation: ready did not match config",
                );
            }
        }
    }
    if output.send(Notice::Ready(startup)).is_err() {
        return stop(
            &mut worker,
            SystemTime::now(),
            "engine closed worker supervision",
            false,
        );
    }
    loop {
        match stopping.try_recv() {
            Ok(when) => return stop(&mut worker, when, "worker stop requested", true),
            Err(TryRecvError::Disconnected) => {
                return stop(
                    &mut worker,
                    SystemTime::now(),
                    "engine closed worker supervision",
                    false,
                );
            }
            Err(TryRecvError::Empty) => (),
        }
        match input.try_recv() {
            Ok(message) => {
                if worker.send(&message).is_err() {
                    return stop(
                        &mut worker,
                        SystemTime::now(),
                        "worker command delivery failed",
                        false,
                    );
                }
            }
            Err(TryRecvError::Disconnected) => {
                return stop(
                    &mut worker,
                    SystemTime::now(),
                    "engine closed worker supervision",
                    false,
                );
            }
            Err(TryRecvError::Empty) => (),
        }
        let output_ended = match worker.recv(STEP) {
            Some(Observation::Message(WorkerMessage::Fatal { .. })) => {
                return fail_protocol(
                    &mut worker,
                    stopping,
                    output,
                    "worker reported fatal during a turn",
                );
            }
            Some(Observation::Message(WorkerMessage::Ready { .. })) => {
                return fail_protocol(
                    &mut worker,
                    stopping,
                    output,
                    "worker protocol violation: duplicate ready",
                );
            }
            Some(Observation::Message(message)) => {
                if output.send(Notice::Message(message)).is_err() {
                    return stop(
                        &mut worker,
                        SystemTime::now(),
                        "engine closed worker supervision",
                        false,
                    );
                }
                false
            }
            Some(Observation::OutputEnded(end)) => {
                if let Some(reason) = protocol_fault(&end) {
                    return fail_protocol(&mut worker, stopping, output, reason);
                }
                true
            }
            None => false,
        };
        // Check the leader even if descendants keep producing stdout.
        let mut evidence = Evidence::default();
        match worker.observe_exit(|observation| evidence.collect(observation)) {
            Ok(Some(exit)) => return closed(exit.tree, "worker exited", evidence),
            Ok(None) if output_ended => {
                return stop(
                    &mut worker,
                    SystemTime::now(),
                    "worker output channel lost",
                    false,
                );
            }
            Err(_) => {
                return stop(
                    &mut worker,
                    SystemTime::now(),
                    "worker exit could not be observed",
                    false,
                );
            }
            Ok(None) => (),
        }
    }
}

fn protocol_fault(end: &OutputEnd) -> Option<&'static str> {
    match end {
        OutputEnd::Protocol(ErrorCode::UnsupportedProtocol) => {
            Some("worker protocol violation: unsupported version")
        }
        OutputEnd::Protocol(_) => Some("worker protocol violation: invalid line or message type"),
        OutputEnd::Oversized => Some("worker protocol violation: line exceeds the limit"),
        OutputEnd::Eof | OutputEnd::Io(_) => None,
    }
}

fn fail_protocol(
    worker: &mut Worker,
    stopping: &Receiver<SystemTime>,
    output: &SyncSender<Notice>,
    reason: &'static str,
) -> Closed {
    // Let the engine commit the observed violation before asking the runner to stop.
    let when = if output.send(Notice::ProtocolFault(reason)).is_ok() {
        stopping.recv().unwrap_or_else(|_| SystemTime::now())
    } else {
        SystemTime::now()
    };
    stop(worker, when, reason, false)
}

fn stop(worker: &mut Worker, when: SystemTime, reason: &'static str, collect: bool) -> Closed {
    let mut evidence = Evidence::default();
    let report = worker.stop(when, |observation| {
        if collect {
            evidence.collect(observation);
        }
    });
    closed(report.exit.tree, reason, evidence)
}

fn closed(tree: Termination, reason: &'static str, evidence: Evidence) -> Closed {
    Closed {
        startup_failure: None,
        containment_unavailable: false,
        proven: tree == Termination::Proven,
        reason,
        evidence,
    }
}

pub(crate) fn start_failure(error: StartError) -> Closed {
    let mut evidence = Evidence::default();
    let (startup_failure, proven, containment_unavailable) = match error {
        StartError::InvalidSpec(_) | StartError::Protocol(_) => {
            (Some("worker start specification is invalid"), true, false)
        }
        StartError::Launch(_) => (Some("worker program could not be launched"), true, false),
        // A containment failure can occur after the process has been created.
        StartError::Containment(_) => (Some("worker containment unavailable"), false, true),
        StartError::NotReady(failure) => (
            match failure.reason {
                ReadinessFailure::Timeout => Some("worker readiness timed out"),
                ReadinessFailure::StartupLimit => Some("worker startup observation limit exceeded"),
                ReadinessFailure::BeforeReady(Observation::Message(WorkerMessage::Fatal {
                    ..
                })) => Some("worker reported fatal during startup"),
                ReadinessFailure::BeforeReady(Observation::OutputEnded(end)) => {
                    evidence.fault = protocol_fault(&end);
                    None
                }
                ReadinessFailure::BeforeReady(Observation::Message(_)) => {
                    evidence.fault = Some("worker protocol violation: message before ready");
                    None
                }
                ReadinessFailure::Io(_) => Some("worker I/O setup failed"),
            },
            failure.cleanup.tree == Termination::Proven,
            false,
        ),
    };
    Closed {
        startup_failure,
        containment_unavailable,
        proven,
        reason: startup_failure
            .or(evidence.fault)
            .unwrap_or("worker channel lost before ready"),
        evidence,
    }
}
