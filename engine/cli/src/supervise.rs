//! Each runner handle has one owner. Disk commits stay on the engine thread.
use std::io;
use std::sync::mpsc::{self, Receiver, SyncSender, TryRecvError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime};

use vocs_engine_protocol::worker::{EngineMessage, Start, WorkerMessage};
use vocs_engine_runner::{
    Limits, Observation, ReadinessFailure, StartError, Termination, Worker, WorkerSpec,
};

const STEP: Duration = Duration::from_millis(10);

pub struct Supervisor {
    pub commands: SyncSender<EngineMessage>,
    pub stop: SyncSender<SystemTime>,
    pub output: Receiver<Notice>,
    pub thread: JoinHandle<()>,
}

pub enum Notice {
    Ready,
    Message(WorkerMessage),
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
    pub broken: bool,
    finish: Option<WorkerMessage>,
}

impl Evidence {
    // Runner cleanup callbacks must not wait for disk or for a free channel slot.
    // Keep a bounded prefix and reserve a slot for a terminal observation.
    fn collect(&mut self, observation: Observation) {
        match observation {
            Observation::Message(WorkerMessage::Fatal { .. }) => self.broken = true,
            Observation::Message(message) if !self.broken => {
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
                self.broken |= end != vocs_engine_runner::OutputEnd::Eof;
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
    let expected_runtime = match start.harness.runtime {
        vocs_engine_protocol::worker::Runtime::Sdk => "sdk",
        vocs_engine_protocol::worker::Runtime::Cli => "cli",
    };
    let mut worker = match Worker::start(spec, start, limits) {
        Ok(worker) => worker,
        Err(error) => return start_failure(error),
    };
    let ready = worker.recv(Duration::ZERO);
    if !matches!(ready, Some(Observation::Message(WorkerMessage::Ready { adapter, .. })) if adapter.id == "pi" && adapter.runtime == expected_runtime)
    {
        let mut closed = stop(
            &mut worker,
            SystemTime::now(),
            "worker readiness did not match config",
            false,
        );
        closed.startup_failure = Some(closed.reason);
        return closed;
    }
    if output.send(Notice::Ready).is_err() {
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
            Some(Observation::Message(
                WorkerMessage::Fatal { .. } | WorkerMessage::Ready { .. },
            )) => {
                return stop(
                    &mut worker,
                    SystemTime::now(),
                    "worker protocol ended",
                    false,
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
            Some(Observation::OutputEnded(_)) => true,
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

fn start_failure(error: StartError) -> Closed {
    let (reason, proven, containment_unavailable) = match error {
        StartError::InvalidSpec(_) | StartError::Protocol(_) => {
            ("worker start specification is invalid", true, false)
        }
        StartError::Launch(_) => ("worker program could not be launched", true, false),
        // A containment failure can occur after the process has been created.
        StartError::Containment(_) => ("worker containment unavailable", false, true),
        StartError::NotReady(failure) => (
            match failure.reason {
                ReadinessFailure::Timeout => "worker readiness timed out",
                ReadinessFailure::BeforeReady(Observation::Message(WorkerMessage::Fatal {
                    ..
                })) => "worker reported fatal during startup",
                _ => "worker channel failed before ready",
            },
            failure.cleanup.tree == Termination::Proven,
            false,
        ),
    };
    Closed {
        startup_failure: Some(reason),
        containment_unavailable,
        proven,
        reason,
        evidence: Evidence::default(),
    }
}
