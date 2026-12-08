use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use vocs_engine_protocol::worker::{
    EngineMessage, RouteProbe, RouteReadiness, WorkerMessage, encode_engine,
};

use crate::{
    ExitObservation, Limits, Observation, OutputEnd, POLL, StartError, Termination, Worker,
    WorkerIdentity, WorkerSpec, platform, remaining,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeFailure {
    Cancelled,
    Timeout,
    WrongReply,
    Io,
    UncleanExit,
}

#[derive(Debug)]
pub struct ProbeReport {
    pub result: Result<Vec<RouteReadiness>, ProbeFailure>,
    pub identity: WorkerIdentity,
    pub exit: ExitObservation,
    pub output_end: Option<OutputEnd>,
}

/// A contained one-shot worker, not a Session. The deadline covers the reply,
/// EOF and leader exit; escalation then uses the runner's termination grace.
pub fn probe(
    spec: WorkerSpec,
    routes: Vec<RouteProbe>,
    timeout: Duration,
    limits: Limits,
) -> Result<ProbeReport, StartError> {
    probe_cancellable(spec, routes, timeout, limits, &AtomicBool::new(false))
}

/// Cancellation uses the same contained tree cleanup as a deadline or a bad reply.
pub fn probe_cancellable(
    spec: WorkerSpec,
    routes: Vec<RouteProbe>,
    timeout: Duration,
    mut limits: Limits,
    cancelled: &AtomicBool,
) -> Result<ProbeReport, StartError> {
    let started = Instant::now();
    if cancelled.load(Ordering::Acquire) {
        return Err(StartError::Launch(std::io::ErrorKind::Interrupted.into()));
    }
    let expected: Vec<_> = routes.iter().map(|entry| entry.route).collect();
    let cwd = spec
        .cwd
        .to_str()
        .ok_or(StartError::InvalidSpec("probe cwd must be UTF-8"))?
        .into();
    let line =
        encode_engine(&EngineMessage::Doctor { cwd, routes }).map_err(StartError::Protocol)?;
    // Drain stderr but never keep provider diagnostics in a readiness report.
    limits.stderr_bytes = 0;
    let (mut worker, input, output) = Worker::launch_using(spec, limits, platform::spawn)?;
    let result = (|| {
        let until = || {
            if cancelled.load(Ordering::Acquire) {
                return Err(ProbeFailure::Cancelled);
            }
            remaining(started, timeout).ok_or(ProbeFailure::Timeout)
        };
        until()?;
        worker
            .start_io(input, output)
            .map_err(|_| ProbeFailure::Io)?;
        worker.enqueue(line, false).map_err(|_| ProbeFailure::Io)?;
        // No further commands. Let the writer finish the queued line before sending EOF.
        worker.input.take();
        let receive = |worker: &mut Worker| loop {
            if let Some(observation) = worker.recv(until()?.min(POLL)) {
                return Ok(observation);
            }
        };
        let reply = match receive(&mut worker)? {
            Observation::Message(WorkerMessage::DoctorResult { routes })
                if routes.iter().map(|entry| entry.route).eq(expected) =>
            {
                routes
            }
            _ => return Err(ProbeFailure::WrongReply),
        };
        if receive(&mut worker)? != Observation::OutputEnded(OutputEnd::Eof) {
            return Err(ProbeFailure::WrongReply);
        }
        loop {
            let delay = until()?.min(POLL);
            if worker
                .tree
                .leader_exited(&mut worker.child)
                .map_err(|_| ProbeFailure::Io)?
            {
                return Ok(reply);
            }
            thread::sleep(delay);
        }
    })();
    worker.close_input();
    let exit = worker.cleanup();
    let result = result.and_then(|reply| {
        if worker.input_error.lock().unwrap().is_some() {
            Err(ProbeFailure::Io)
        } else if exit.force_requested
            || exit.tree != Termination::Proven
            || !exit.status.is_some_and(|status| status.success())
        {
            Err(ProbeFailure::UncleanExit)
        } else {
            Ok(reply)
        }
    });
    Ok(ProbeReport {
        result,
        identity: worker.identity.clone(),
        exit,
        output_end: worker.end_seen.take(),
    })
}
