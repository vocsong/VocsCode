//! Supervised worker stdio and process-tree lifecycle. This is not a sandbox.

pub mod fixture;
mod output;
#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;
#[cfg(not(any(windows, target_os = "linux")))]
#[path = "unsupported.rs"]
mod platform;

use std::collections::VecDeque;
use std::ffi::OsString;
use std::io::{self, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant, SystemTime};
use vocs_engine_protocol::ErrorCode;
use vocs_engine_protocol::worker::{EngineMessage, Finish, Start, WorkerMessage, encode_engine};

const POLL: Duration = Duration::from_millis(10);

#[derive(Debug, Clone)]
pub struct WorkerSpec {
    pub program: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
    pub env: Vec<(OsString, OsString)>,
}

#[derive(Debug, Clone)]
pub struct Limits {
    pub start_timeout: Duration,
    pub stop_grace: Duration,
    pub exit_grace: Duration,
    pub termination_grace: Duration,
    pub stderr_bytes: usize,
    pub outbound_messages: usize,
    pub inbound_messages: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            start_timeout: Duration::from_secs(10),
            stop_grace: Duration::from_secs(3),
            exit_grace: Duration::from_secs(2),
            termination_grace: Duration::from_secs(2),
            stderr_bytes: 16 * 1024,
            outbound_messages: 8,
            inbound_messages: 32,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Containment {
    WindowsJob,
    UnixProcessGroup,
    Unavailable(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessStart {
    /// 100 ns units since 1601-01-01 UTC, from the live process handle.
    WindowsFileTime(u64),
    /// Kernel start ticks since boot, scoped to the boot ID and local PID namespace.
    LinuxBootTicks { boot_id: String, ticks: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerIdentity {
    pub pid: u32,
    pub start: ProcessStart,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutputEnd {
    Eof,
    Protocol(ErrorCode),
    Oversized,
    Io(String),
    QueueFull,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Observation {
    Message(WorkerMessage),
    OutputEnded(OutputEnd),
}

#[derive(Debug)]
pub enum StartError {
    InvalidSpec(&'static str),
    Protocol(ErrorCode),
    Launch(io::Error),
    Containment(Containment),
    NotReady(Box<StartFailure>),
}

impl StartError {
    pub(crate) fn unavailable(reason: impl Into<String>) -> Self {
        Self::Containment(Containment::Unavailable(reason.into()))
    }
}

#[derive(Debug)]
pub enum ReadinessFailure {
    Timeout,
    BeforeReady(Observation),
    Io(io::Error),
}

#[derive(Debug)]
pub struct StartFailure {
    pub reason: ReadinessFailure,
    pub identity: WorkerIdentity,
    pub cleanup: ExitObservation,
    pub stderr_tail: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SendError {
    LifecycleCommand,
    AttemptInProgress,
    Protocol(ErrorCode),
    QueueFull,
    InputClosed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Termination {
    Proven,
    Unproven(String),
}

#[derive(Debug)]
pub struct ExitObservation {
    pub status: Option<ExitStatus>,
    pub tree: Termination,
    /// Escalation was attempted; this is not evidence of termination.
    pub force_requested: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnOutcome {
    pub attempt_id: String,
    pub outcome: Finish,
    pub reason: Option<String>,
}

#[derive(Debug)]
pub struct StopReport {
    pub requested_at: SystemTime,
    /// Whether stop was queued, not whether it was received or obeyed.
    pub stop_queued: Result<(), SendError>,
    pub outcome: Option<TurnOutcome>,
    pub exit: ExitObservation,
    pub output_end: Option<OutputEnd>,
    pub input_error: Option<String>,
    pub stderr_tail: Vec<u8>,
}

struct Input {
    bytes: Vec<u8>,
    stop: bool,
}

type Shared<T> = Arc<Mutex<T>>;

/// Owned by the engine, independently of the lifetime of any client connection.
/// Dropping this owner is emergency cleanup, not a protocol stop.
pub struct Worker {
    child: Child,
    tree: platform::Tree,
    identity: WorkerIdentity,
    limits: Limits,
    input: Option<SyncSender<Input>>,
    queued_commands: Arc<AtomicUsize>,
    input_closing: Arc<AtomicBool>,
    input_error: Shared<Option<String>>,
    output: Receiver<WorkerMessage>,
    output_end: Shared<Option<OutputEnd>>,
    end_seen: Option<OutputEnd>,
    ready: Option<WorkerMessage>,
    stderr: Shared<VecDeque<u8>>,
    io_threads: Vec<JoinHandle<()>>,
    attempt: Option<String>,
    outcome: Option<TurnOutcome>,
    cleaned: bool,
}

impl Worker {
    /// Start under containment and wait for ready. The first observation is the ready message.
    pub fn start(spec: WorkerSpec, start: Start, limits: Limits) -> Result<Self, StartError> {
        if !spec.program.is_absolute() || !spec.cwd.is_absolute() {
            return Err(StartError::InvalidSpec("program and cwd must be absolute"));
        }
        if limits.inbound_messages == 0 || limits.outbound_messages == 0 {
            return Err(StartError::InvalidSpec("queue capacities must be positive"));
        }
        // Stop has its own slot even when ordinary commands are backpressured.
        let input_capacity = limits
            .outbound_messages
            .checked_add(1)
            .ok_or(StartError::InvalidSpec("outbound capacity too large"))?;
        let start =
            encode_engine(&EngineMessage::Start(Box::new(start))).map_err(StartError::Protocol)?;
        let mut command = Command::new(spec.program);
        command
            .args(spec.args)
            .current_dir(spec.cwd)
            .env_clear()
            .envs(spec.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let (child, tree, process_start) = platform::spawn(&mut command)?;
        let started = Instant::now();
        let (output_tx, output) = mpsc::sync_channel(limits.inbound_messages);
        let (input_tx, input_rx) = mpsc::sync_channel(input_capacity);
        let mut worker = Self {
            identity: WorkerIdentity {
                pid: child.id(),
                start: process_start,
            },
            child,
            tree,
            limits,
            input: Some(input_tx),
            queued_commands: Arc::default(),
            input_closing: Arc::default(),
            input_error: Arc::default(),
            output,
            output_end: Arc::default(),
            end_seen: None,
            ready: None,
            stderr: Arc::default(),
            io_threads: Vec::new(),
            attempt: None,
            outcome: None,
            cleaned: false,
        };
        let reason = match worker.start_io(input_rx, output_tx) {
            Ok(()) => match worker.enqueue(start, false) {
                Ok(()) => match worker.recv(
                    worker
                        .limits
                        .start_timeout
                        .saturating_sub(started.elapsed()),
                ) {
                    Some(Observation::Message(ready @ WorkerMessage::Ready { .. })) => {
                        worker.ready = Some(ready);
                        return Ok(worker);
                    }
                    Some(observation) => ReadinessFailure::BeforeReady(observation),
                    None => ReadinessFailure::Timeout,
                },
                Err(_) => ReadinessFailure::Io(io::Error::other("could not queue start")),
            },
            Err(error) => ReadinessFailure::Io(error),
        };
        worker.close_input();
        let cleanup = worker.cleanup();
        Err(StartError::NotReady(Box::new(StartFailure {
            reason,
            cleanup,
            identity: worker.identity.clone(),
            stderr_tail: worker.stderr_tail(),
        })))
    }

    pub fn identity(&self) -> &WorkerIdentity {
        &self.identity
    }

    pub fn containment(&self) -> Containment {
        if cfg!(windows) {
            Containment::WindowsJob
        } else {
            Containment::UnixProcessGroup
        }
    }

    /// Returns raw diagnostic bytes. Stderr is never interpreted as protocol traffic.
    pub fn stderr_tail(&self) -> Vec<u8> {
        self.stderr.lock().unwrap().iter().copied().collect()
    }

    /// Queue a turn or approval decision. Start and stop go through the lifecycle methods.
    pub fn send(&mut self, message: &EngineMessage) -> Result<(), SendError> {
        if matches!(
            message,
            EngineMessage::Start(_) | EngineMessage::Stop { .. }
        ) {
            return Err(SendError::LifecycleCommand);
        }
        if matches!(message, EngineMessage::Turn { .. })
            && self.attempt.is_some()
            && self.outcome.is_none()
        {
            return Err(SendError::AttemptInProgress);
        }
        self.enqueue(encode_engine(message).map_err(SendError::Protocol)?, false)?;
        if let EngineMessage::Turn { attempt_id, .. } = message {
            self.attempt = Some(attempt_id.clone());
            self.outcome = None;
        }
        Ok(())
    }

    /// Observations are in stdout order. The terminal observation is delivered once;
    /// `None` means the timeout elapsed or the terminal observation was already delivered.
    pub fn recv(&mut self, timeout: Duration) -> Option<Observation> {
        if let Some(ready) = self.ready.take() {
            return Some(Observation::Message(ready));
        }
        if self.end_seen.is_some() {
            return None;
        }
        match self.output.recv_timeout(timeout) {
            Ok(message) => {
                if let WorkerMessage::TurnFinished {
                    attempt_id,
                    outcome,
                    reason,
                } = &message
                    && self.attempt.as_ref() == Some(attempt_id)
                    && self.outcome.is_none()
                {
                    self.outcome = Some(TurnOutcome {
                        attempt_id: attempt_id.clone(),
                        outcome: *outcome,
                        reason: reason.clone(),
                    });
                }
                Some(Observation::Message(message))
            }
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                let end = self.output_end.lock().unwrap().take().unwrap_or_else(|| {
                    OutputEnd::Io("stdout reader did not report its exit".into())
                });
                self.end_seen = Some(end.clone());
                Some(Observation::OutputEnded(end))
            }
        }
    }

    /// Consume the owned worker after an explicit stop. Pending stdout observations are
    /// delivered to `observe`; use a prompt, nonblocking callback.
    pub fn stop(mut self, mut observe: impl FnMut(Observation)) -> StopReport {
        let requested_at = SystemTime::now();
        let start = Instant::now();
        let stop = encode_engine(&EngineMessage::Stop {}).expect("stop is a fixed protocol line");
        let stop_queued = self.enqueue(stop, true);
        while let Some(remaining) = remaining(start, self.limits.stop_grace) {
            if self.attempt.is_none() || self.outcome.is_some() || self.end_seen.is_some() {
                break;
            }
            self.observe_for(remaining.min(POLL), &mut observe);
        }
        self.close_input();
        let start = Instant::now();
        while let Some(remaining) = remaining(start, self.limits.exit_grace) {
            if !matches!(self.tree.leader_exited(&mut self.child), Ok(false)) {
                break;
            }
            self.observe_for(remaining.min(POLL), &mut observe);
        }
        let exit = self.cleanup_observing(&mut observe);
        StopReport {
            requested_at,
            stop_queued,
            outcome: self.outcome.take(),
            exit,
            output_end: self.end_seen.take(),
            input_error: self.input_error.lock().unwrap().clone(),
            stderr_tail: self.stderr_tail(),
        }
    }

    fn enqueue(&self, bytes: Vec<u8>, stop: bool) -> Result<(), SendError> {
        let input = self.input.as_ref().ok_or(SendError::InputClosed)?;
        if !stop {
            // Only the owner enqueues, so the writer can only lower this count between
            // the check and the increment. Increment before sending to avoid underflow.
            if self.queued_commands.load(Ordering::Relaxed) >= self.limits.outbound_messages {
                return Err(SendError::QueueFull);
            }
            self.queued_commands.fetch_add(1, Ordering::Relaxed);
        }
        input.try_send(Input { bytes, stop }).map_err(|error| {
            if !stop {
                self.queued_commands.fetch_sub(1, Ordering::Relaxed);
            }
            match error {
                TrySendError::Full(_) => SendError::QueueFull,
                TrySendError::Disconnected(_) => SendError::InputClosed,
            }
        })
    }

    fn close_input(&mut self) {
        // Discard queued work. A write already blocked in the kernel can only finish
        // when the worker reads or its pipe closes; never wait on that writer here.
        self.input_closing.store(true, Ordering::Release);
        self.input.take();
    }

    fn observe_for(&mut self, duration: Duration, observe: &mut impl FnMut(Observation)) {
        if self.end_seen.is_some() {
            thread::sleep(duration);
        } else if let Some(observation) = self.recv(duration) {
            observe(observation);
        }
    }

    fn cleanup(&mut self) -> ExitObservation {
        self.cleanup_observing(&mut |_| {})
    }

    fn cleanup_observing(&mut self, observe: &mut impl FnMut(Observation)) -> ExitObservation {
        let force_requested = !matches!(self.tree.empty(), Ok(true));
        let mut problem = None;
        if force_requested {
            // Confirm we still own the waitable leader before sending a numeric PGID signal.
            if let Err(error) = self
                .tree
                .leader_exited(&mut self.child)
                .and_then(|_| self.tree.terminate())
            {
                problem = Some(format!("could not terminate tree: {error}"));
            }
        }
        let start = Instant::now();
        let mut status = None;
        let tree = loop {
            if status.is_none() {
                match self.child.try_wait() {
                    Ok(observed) => status = observed,
                    Err(error) => {
                        problem.get_or_insert_with(|| format!("could not observe exit: {error}"));
                    }
                }
            }
            let gone = match self.tree.empty() {
                Ok(empty) => empty && status.is_some(),
                Err(error) => {
                    problem.get_or_insert_with(|| format!("could not inspect tree: {error}"));
                    false
                }
            };
            if gone
                && self.end_seen.is_some()
                && self.io_threads.iter().all(JoinHandle::is_finished)
            {
                break Termination::Proven;
            }
            match remaining(start, self.limits.termination_grace) {
                Some(remaining) => self.observe_for(remaining.min(POLL), observe),
                None if gone => break Termination::Proven,
                None => {
                    break Termination::Unproven(problem.unwrap_or_else(|| {
                        "process tree not observed empty before deadline".into()
                    }));
                }
            }
        };
        self.cleaned = true;
        ExitObservation {
            status,
            tree,
            force_requested,
        }
    }

    fn start_io(
        &mut self,
        input: Receiver<Input>,
        output: SyncSender<WorkerMessage>,
    ) -> io::Result<()> {
        let mut stdin = self.child.stdin.take().expect("piped stdin");
        let closing = self.input_closing.clone();
        let input_error = self.input_error.clone();
        let queued_commands = self.queued_commands.clone();
        self.io_threads
            .push(
                thread::Builder::new()
                    .name("worker-stdin".into())
                    .spawn(move || {
                        while let Ok(frame) = input.recv() {
                            if !frame.stop {
                                queued_commands.fetch_sub(1, Ordering::Relaxed);
                                if closing.load(Ordering::Acquire) {
                                    continue;
                                }
                            }
                            if let Err(error) = stdin.write_all(&frame.bytes) {
                                *input_error.lock().unwrap() = Some(error.to_string());
                                break;
                            }
                        }
                    })?,
            );

        let mut stdout = BufReader::new(self.child.stdout.take().expect("piped stdout"));
        let output_end = self.output_end.clone();
        self.io_threads
            .push(
                thread::Builder::new()
                    .name("worker-stdout".into())
                    .spawn(move || {
                        let end = loop {
                            match output::read_message(&mut stdout) {
                                Ok(message) => match output.try_send(message) {
                                    Ok(()) => {}
                                    Err(TrySendError::Full(_)) => break OutputEnd::QueueFull,
                                    Err(TrySendError::Disconnected(_)) => return,
                                },
                                Err(end) => break end,
                            }
                        };
                        *output_end.lock().unwrap() = Some(end);
                    })?,
            );

        let mut stderr = self.child.stderr.take().expect("piped stderr");
        let tail = self.stderr.clone();
        let capacity = self.limits.stderr_bytes;
        self.io_threads
            .push(
                thread::Builder::new()
                    .name("worker-stderr".into())
                    .spawn(move || {
                        let mut bytes = [0; 4096];
                        loop {
                            match stderr.read(&mut bytes) {
                                Ok(0) => break,
                                Ok(n) => output::append_tail(
                                    &mut tail.lock().unwrap(),
                                    &bytes[..n],
                                    capacity,
                                ),
                                Err(error) if error.kind() == io::ErrorKind::Interrupted => {
                                    continue;
                                }
                                Err(_) => break,
                            }
                        }
                    })?,
            );
        Ok(())
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        if !self.cleaned {
            self.close_input();
            self.cleanup();
        }
    }
}

fn remaining(since: Instant, timeout: Duration) -> Option<Duration> {
    let time = timeout.saturating_sub(since.elapsed());
    (!time.is_zero()).then_some(time)
}
