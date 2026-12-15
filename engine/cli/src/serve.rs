#[cfg(test)]
#[path = "serve_tests.rs"]
mod tests;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::TryRecvError;
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};
use vocs_engine_core::{
    self as core, AttemptId, Effect, Observation, SessionId, Terminal, Transition, WriterState,
};
use vocs_engine_protocol::worker::{
    EngineMessage, Finish, Paths, PermissionMode, Start, WorkerMessage, WorkerSession,
};
use vocs_engine_protocol::{self as wire, ErrorCode, Operation, Reply, ReplyBody, Request};
use vocs_engine_store::{self as store, Credentials, Intent, NewSession, Store};
use vocs_engine_transport::{EngineTransport, Frame, MailboxEngine, PrivateDir};

use crate::{
    Failure, Result,
    bridge::{
        WireResult, decision_to_wire, error, kind_to_core, kind_to_wire, mutation, reply, route,
        snapshot_view,
    },
    config::{self, Config},
    local::{self, Grant, IdSource, RunMarker, now_ms},
    print, readiness,
    supervise::{Closed, Notice, Supervisor},
};

const IDLE: Duration = Duration::from_millis(10);
const TAKE_BACKOFF: Duration = Duration::from_millis(50);
type SessionEffects = (SessionId, Vec<Effect>);

struct Engine {
    root: PathBuf,
    config: Config,
    store: Store,
    workers: BTreeMap<SessionId, Slot>,
    containment: wire::Readiness,
    readiness: readiness::Cache,
    store_unusable: Option<&'static str>,
}

struct Slot {
    writer: u64,
    kind: core::SessionKind,
    supervisor: Supervisor,
    active: Option<Active>,
    closing: bool,
    protocol_fault: bool,
}

struct Active {
    id: AttemptId,
    initial_input: Option<String>,
    // Don't admit a new turn on a worker that is still unwinding its stop.
    deferred_finish: Option<Terminal>,
}

impl Slot {
    fn stop(&mut self, when: SystemTime) {
        if !self.closing {
            self.closing = true;
            let _ = self.supervisor.stop.try_send(when);
        }
    }
}

pub(crate) mod chat;

pub fn run(state: &Path, config_path: &Path) -> Result<()> {
    let (root, mailbox) = local::mailbox(state, false)?;
    let mut mailbox = mailbox.engine().map_err(Failure::transport)?;
    let config = Config::read(config_path)?;
    if config.harness.id != wire::worker::HarnessId::Pi {
        return Err(Failure::usage(
            "subscription routes require foreground chat",
        ));
    }
    let store = local::store(&root)?;
    drop(
        PrivateDir::create(&root.join("workers"))
            .map_err(|_| Failure::unavailable("cannot prepare worker state root"))?,
    );
    let marker = RunMarker::publish(&root)?;
    let mut engine = Engine {
        root,
        config,
        store,
        workers: BTreeMap::new(),
        containment: wire::Readiness::Unknown,
        readiness: readiness::Cache::default(),
        store_unusable: None,
    };
    print(&json!({"outcome":"serving"}))?;
    let result = engine.serve(&mut mailbox, &marker);
    engine.shutdown();
    result
}

impl Engine {
    fn serve(&mut self, mailbox: &mut MailboxEngine, marker: &RunMarker) -> Result<()> {
        let mut retry_take_at = Instant::now();
        while !marker.stopping() && self.store_unusable.is_none() {
            let mut progress = self.pump();
            if self.store_unusable.is_none() && Instant::now() >= retry_take_at {
                match mailbox.take() {
                    Ok(Some(frame)) => {
                        self.service_frame(mailbox, frame);
                        progress = true;
                    }
                    Ok(None) => (),
                    Err(error) => {
                        eprintln!("vocs-engine: mailbox take failed: {error}");
                        retry_take_at = Instant::now() + TAKE_BACKOFF;
                    }
                }
            }
            while let Some(issue) = mailbox.next_issue() {
                eprintln!("vocs-engine: mailbox: {issue}");
            }
            if !progress {
                std::thread::sleep(IDLE);
            }
        }
        self.store_unusable
            .map_or(Ok(()), |reason| Err(Failure::unavailable(reason)))
    }

    fn service_frame(&mut self, mailbox: &mut impl EngineTransport, frame: Frame) {
        let when = SystemTime::now();
        let (reply, committed) = self.answer(frame);
        if let Err(error) = mailbox.reply(&reply) {
            eprintln!("vocs-engine: mailbox reply publish failed: {error}");
        }
        // The commit, not the delivery of the acknowledgement, authorizes the effects.
        if let Some((grant, session, effects)) = committed {
            for effect in effects {
                self.effect(&session, &grant, effect, when);
            }
        }
    }

    fn answer(&mut self, frame: Frame) -> (Reply, Option<(Grant, SessionId, Vec<Effect>)>) {
        let raw = frame.request.get();
        let request = match Request::decode(raw.as_bytes()) {
            Ok(request) if !request.request_id.is_empty() => request,
            result => {
                let code = if result.err() == Some(ErrorCode::UnsupportedProtocol) {
                    ErrorCode::UnsupportedProtocol
                } else {
                    ErrorCode::InvalidRequest
                };
                let id = serde_json::from_str::<Value>(raw)
                    .ok()
                    .and_then(|v| {
                        v.get("request_id")
                            .and_then(Value::as_str)
                            .filter(|id| {
                                id.chars().take(core::MAX_INTENT_CHARS + 1).count()
                                    <= core::MAX_INTENT_CHARS
                            })
                            .map(str::to_owned)
                    })
                    .unwrap_or_default();
                return (reply(id, error(code)), None);
            }
        };
        let Some(grant) = Grant::from_token(frame.grant) else {
            return (
                reply(request.request_id, error(ErrorCode::NotAuthorized)),
                None,
            );
        };
        let result = self.request(&request, grant.auth());
        match result {
            Ok((body, effect)) => {
                let reply = reply(request.request_id, body);
                // A single rendered snapshot can be larger than the stored payload.
                // Pages are already sized by the store. Keep the envelope replyable.
                let reply = if matches!(reply.result, ReplyBody::Session { .. })
                    && serde_json::to_vec(&reply)
                        .is_ok_and(|data| data.len() >= wire::MAX_LINE_BYTES)
                {
                    wire::Reply {
                        result: error(ErrorCode::LimitExceeded),
                        ..reply
                    }
                } else {
                    reply
                };
                (reply, effect.map(|(id, effects)| (grant, id, effects)))
            }
            Err(code) => (reply(request.request_id, error(code)), None),
        }
    }

    fn request(
        &mut self,
        request: &Request,
        auth: Credentials<'_>,
    ) -> WireResult<(ReplyBody, Option<SessionEffects>)> {
        use Operation::*;
        if let Some(id) = request.intent()? {
            let canonical = request.canonical()?;
            let intent = Intent {
                credentials: auth,
                id: &id,
                canonical: &canonical,
            };
            let result = match &request.body.operation {
                SessionCreate {
                    kind,
                    workspace,
                    predecessor,
                    harness,
                    target,
                    auth_route,
                } => {
                    route(target, harness, auth_route)?;
                    let workspace = workspace
                        .as_deref()
                        .map(|path| local::workspace(path).ok_or(ErrorCode::InvalidRequest))
                        .transpose()?;
                    self.store.create(
                        intent,
                        NewSession {
                            kind: kind_to_core(*kind),
                            workspace,
                            predecessor: predecessor.as_deref().map(SessionId::from).as_ref(),
                        },
                        &mut IdSource,
                        &mut now_ms,
                    )
                }
                op => {
                    let (id, command) = mutation(op)?;
                    self.store
                        .admit(intent, &id, command, &mut IdSource, &mut now_ms)
                }
            };
            let Transition {
                receipt, effects, ..
            } = self.checked(result)?;
            let receipt = receipt.ok_or(ErrorCode::InvalidState)?;
            let body = ReplyBody::Accepted {
                operation_id: receipt.operation_id.as_str().into(),
                session_id: receipt.session_id.as_str().into(),
                revision: receipt.revision,
                controller_generation: Some(receipt.generation),
            };
            return Ok((
                body,
                (!effects.is_empty()).then_some((receipt.session_id, effects)),
            ));
        }
        if matches!(request.body.operation, EngineInfo {} | RunnerDoctor { .. }) {
            let result = self.store.has_grant(auth);
            if !self.checked(result)? {
                return Err(ErrorCode::NotAuthorized);
            }
        }
        let body = match &request.body.operation {
            EngineInfo {} => ReplyBody::Info {
                engine_version: crate::VERSION.into(),
                transport: "file_mailbox".into(),
                capabilities: vec!["sessions".into(), "session.stop_worker".into()],
                target: wire::Target {
                    os: std::env::consts::OS.into(),
                    arch: std::env::consts::ARCH.into(),
                },
            },
            RunnerDoctor {
                target,
                harness,
                auth_route,
            } => {
                route(target, harness, auth_route)?;
                self.doctor()
            }
            SessionGet { session_id } => {
                let result = self
                    .store
                    .snapshot(auth, &SessionId::from(session_id.as_str()));
                ReplyBody::Session {
                    snapshot: Box::new(snapshot_view(self.checked(result)?)?),
                }
            }
            SessionEvents {
                session_id,
                after_seq,
            } => {
                let result = self.store.events(
                    auth,
                    &SessionId::from(session_id.as_str()),
                    *after_seq,
                    store::MAX_PAGE_EVENTS,
                    &request.request_id,
                );
                ReplyBody::Events {
                    events: self.checked(result)?.events,
                }
            }
            OperationGet { operation_id } => {
                let result = self
                    .store
                    .operation(auth, &core::OperationId::from(operation_id.as_str()));
                let receipt = self.checked(result)?;
                ReplyBody::Operation {
                    receipt: wire::ReceiptView {
                        operation_id: receipt.operation_id.as_str().into(),
                        session_id: receipt.session_id.as_str().into(),
                        revision: receipt.revision,
                        controller_generation: receipt.generation,
                    },
                }
            }
            _ => return Err(ErrorCode::InvalidRequest),
        };
        Ok((body, None))
    }

    fn doctor(&mut self) -> ReplyBody {
        use wire::{CheckName::*, Readiness::*};
        let check = |name, status, detail: Option<&str>| wire::DoctorCheck {
            name,
            status,
            detail: detail.map(str::to_owned),
            auth: None,
            version: None,
        };
        let mut checks = vec![
            check(StateDirectory, Ready, None),
            check(Store, Ready, None),
            check(
                WorkerProgram,
                if self.config.program_present() {
                    Ready
                } else {
                    Missing
                },
                None,
            ),
            check(
                Containment,
                self.containment,
                Some("checked at worker launch"),
            ),
            check(Harness, Unknown, Some("sign-in is not probed")),
        ];
        let (routes, readiness) = self.readiness.request(&self.root, &self.config);
        checks.extend(routes);
        ReplyBody::Doctor {
            target: config::TARGET.into(),
            harness: config::HARNESS.into(),
            checks,
            readiness,
        }
    }

    fn checked<T>(&mut self, result: store::Result<T>) -> WireResult<T> {
        result.map_err(|err| match err {
            store::Error::Core(err) => err.into(),
            store::Error::CursorAhead { .. } => ErrorCode::InvalidRequest,
            store::Error::EventDoesNotFit => ErrorCode::LimitExceeded,
            store::Error::WriteUncertain => {
                self.store_unusable =
                    Some("store write uncertain; reopen before retrying the same intent");
                ErrorCode::RecoveryRequired
            }
            store::Error::InUse => {
                self.store_unusable = Some("exclusive store access lost; reopen before retrying");
                ErrorCode::RecoveryRequired
            }
            _ => {
                eprintln!("vocs-engine: store operation failed: {err}");
                ErrorCode::InvalidState
            }
        })
    }

    fn observe(&mut self, id: &SessionId, attempt: &AttemptId, observation: Observation) -> bool {
        let result = self
            .store
            .observe(id, attempt, observation, &mut IdSource, &mut now_ms);
        match self.checked(result) {
            Ok(_) => true,
            Err(code) => {
                eprintln!("vocs-engine: dropped worker observation: {code:?}");
                false
            }
        }
    }

    fn channel_lost(&mut self, id: &SessionId, attempt: &AttemptId) {
        let result = self.store.channel_lost(id, attempt, &mut now_ms);
        if let Err(code) = self.checked(result) {
            eprintln!("vocs-engine: could not record channel loss: {code:?}");
        }
    }

    fn writer_stopped(&mut self, id: &SessionId, writer: u64, proven: bool, reason: &str) {
        let result = self
            .store
            .writer_stopped(id, writer, proven, reason.into(), &mut now_ms);
        if let Err(code) = self.checked(result) {
            eprintln!("vocs-engine: could not record worker cleanup: {code:?}");
        }
    }

    fn dispatch_failed(&mut self, id: &SessionId, attempt: &AttemptId, reason: &str) {
        eprintln!("vocs-engine: {reason}");
        self.observe(
            id,
            attempt,
            Observation::DispatchFailed {
                reason: reason.into(),
            },
        );
    }

    fn effect(&mut self, id: &SessionId, grant: &Grant, effect: Effect, when: SystemTime) {
        match effect {
            Effect::Dispatch { attempt, input } => self.dispatch(id, grant.auth(), attempt, input),
            Effect::DeliverDecision {
                attempt,
                handle,
                decision,
            } => {
                if let Some(slot) = self.workers.get_mut(id) {
                    if !slot.closing
                        && slot
                            .active
                            .as_ref()
                            .is_some_and(|active| active.id == attempt)
                        && slot
                            .supervisor
                            .commands
                            .try_send(EngineMessage::ApprovalDecision {
                                handle,
                                outcome: decision_to_wire(decision),
                            })
                            .is_err()
                    {
                        eprintln!("vocs-engine: could not enqueue approval decision");
                        slot.stop(when);
                    }
                } else {
                    self.channel_lost(id, &attempt);
                }
            }
            Effect::RequestStop { attempt } => {
                if let Some(slot) = self.workers.get_mut(id) {
                    slot.stop(when);
                } else {
                    self.channel_lost(id, &attempt);
                }
            }
            Effect::StopWriter { writer } => {
                if let Some(slot) = self
                    .workers
                    .get_mut(id)
                    .filter(|slot| slot.writer == writer)
                {
                    slot.stop(when);
                } else {
                    self.writer_stopped(id, writer, false, "worker handle unavailable");
                }
            }
        }
    }

    fn dispatch(
        &mut self,
        id: &SessionId,
        auth: Credentials<'_>,
        attempt: AttemptId,
        input: String,
    ) {
        let result = self.store.snapshot(auth, id);
        let Ok(snapshot) = self.checked(result) else {
            self.dispatch_failed(id, &attempt, "session snapshot unavailable for dispatch");
            return;
        };
        if let Some(path) = &snapshot.workspace
            && local::workspace(path).as_ref() != Some(path)
        {
            self.dispatch_failed(id, &attempt, "workspace is missing or has changed identity");
            if let Some(slot) = self.workers.get_mut(id) {
                slot.stop(SystemTime::now());
            }
            return;
        }
        if let Some(mut slot) = self.workers.remove(id) {
            if !slot.closing
                && slot.active.is_none()
                && matches!(snapshot.writer, WriterState::Live { writer, stop_requested: false } if writer == slot.writer)
            {
                self.send_turn(id, &mut slot, attempt, input, true);
            } else {
                self.dispatch_failed(
                    id,
                    &attempt,
                    "session worker is not available for a new turn",
                );
            }
            self.workers.insert(id.clone(), slot);
            return;
        }
        if snapshot.writer != WriterState::Absent {
            self.dispatch_failed(id, &attempt, "existing worker has no usable handle");
            return;
        }
        if self.workers.len() >= self.config.max_workers {
            self.dispatch_failed(id, &attempt, "worker limit reached");
            return;
        }
        let (spec, start) = match self.prepare(&snapshot) {
            Ok(value) => value,
            Err(reason) => {
                self.dispatch_failed(id, &attempt, reason);
                return;
            }
        };
        let result = self.store.writer_started(id, &mut now_ms);
        let Ok(writer) = self.checked(result) else {
            self.dispatch_failed(id, &attempt, "could not commit writer intent");
            return;
        };
        if !self.observe(id, &attempt, Observation::Starting) {
            self.dispatch_failed(id, &attempt, "could not record worker starting");
            self.writer_stopped(id, writer, true, "worker was not created");
            return;
        }
        match Supervisor::spawn(spec, start, self.config.limits.clone()) {
            Ok(supervisor) => {
                self.workers.insert(
                    id.clone(),
                    Slot {
                        writer,
                        kind: snapshot.kind,
                        supervisor,
                        active: Some(Active {
                            id: attempt,
                            initial_input: Some(input),
                            deferred_finish: None,
                        }),
                        closing: false,
                        protocol_fault: false,
                    },
                );
            }
            Err(_) => {
                self.dispatch_failed(id, &attempt, "could not start worker supervisor");
                self.writer_stopped(id, writer, true, "worker was not created");
            }
        }
    }

    fn prepare(
        &self,
        snapshot: &core::Snapshot,
    ) -> std::result::Result<(vocs_engine_runner::WorkerSpec, Start), &'static str> {
        let id = snapshot.id.as_str();
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            return Err("invalid stored session identity");
        }
        let state = PrivateDir::create(&self.root.join("workers").join(id))
            .map_err(|_| "could not open private worker state")?;
        let workspace = snapshot.workspace.clone();
        let cwd = workspace
            .as_deref()
            .map(PathBuf::from)
            .unwrap_or_else(|| state.path().to_owned());
        let native_ref = self
            .store
            .native_ref(&snapshot.id)
            .map_err(|_| "could not read private worker state")?;
        let start = Start {
            session: WorkerSession {
                id: id.into(),
                kind: kind_to_wire(snapshot.kind),
                workspace,
                permission_mode: PermissionMode::Ask,
            },
            harness: self.config.harness.clone(),
            paths: Paths {
                resources: self.config.resources.clone(),
                state: state
                    .path()
                    .to_str()
                    .ok_or("worker state path is not UTF-8")?
                    .into(),
            },
            native_ref,
        };
        Ok((self.config.spec(cwd, state.path()), start))
    }

    fn send_turn(
        &mut self,
        id: &SessionId,
        slot: &mut Slot,
        attempt: AttemptId,
        input: String,
        reused: bool,
    ) {
        slot.active = Some(Active {
            id: attempt.clone(),
            initial_input: None,
            deferred_finish: None,
        });
        if (!reused || self.observe(id, &attempt, Observation::Starting))
            && self.observe(id, &attempt, Observation::Running)
            && slot
                .supervisor
                .commands
                .try_send(EngineMessage::Turn {
                    attempt_id: attempt.as_str().into(),
                    input: wire::TurnInput { text: input },
                })
                .is_ok()
        {
            return;
        }
        eprintln!("vocs-engine: could not dispatch worker turn");
        slot.stop(SystemTime::now());
    }

    fn pump(&mut self) -> bool {
        let mut progress = false;
        for id in self.workers.keys().cloned().collect::<Vec<_>>() {
            let mut slot = self
                .workers
                .remove(&id)
                .expect("worker was in this loop's key set");
            let message = slot.supervisor.output.try_recv();
            progress |= !matches!(message, Err(TryRecvError::Empty));
            match message {
                Ok(Notice::Ready(startup)) => {
                    self.containment = wire::Readiness::Ready;
                    for message in startup {
                        self.message(&id, &mut slot, message);
                    }
                    if !slot.closing
                        && let Some(active) = slot.active.as_mut()
                        && let Some(input) = active.initial_input.take()
                    {
                        let attempt = active.id.clone();
                        self.send_turn(&id, &mut slot, attempt, input, false);
                    }
                }
                Ok(Notice::Message(message)) => self.message(&id, &mut slot, message),
                Ok(Notice::ProtocolFault(reason)) => self.protocol_failed(&id, &mut slot, reason),
                Ok(Notice::Closed(closed)) => {
                    self.closed(&id, slot, closed);
                    continue;
                }
                Err(TryRecvError::Disconnected) => {
                    self.closed(
                        &id,
                        slot,
                        Closed {
                            startup_failure: None,
                            containment_unavailable: false,
                            proven: false,
                            reason: "worker supervisor lost",
                            evidence: Default::default(),
                        },
                    );
                    continue;
                }
                Err(TryRecvError::Empty) => (),
            }
            self.workers.insert(id, slot);
        }
        progress
    }

    fn protocol_failed(&mut self, id: &SessionId, slot: &mut Slot, reason: &'static str) {
        if !slot.protocol_fault {
            slot.protocol_fault = true;
            eprintln!("vocs-engine: {reason}");
            if let Some(active) = &slot.active
                && active.deferred_finish.is_none()
                && self.observe(
                    id,
                    &active.id,
                    Observation::ProtocolFailed {
                        reason: reason.into(),
                    },
                )
            {
                slot.active = None;
            }
        }
        slot.stop(SystemTime::now());
    }

    fn message(&mut self, id: &SessionId, slot: &mut Slot, message: WorkerMessage) {
        if slot.protocol_fault {
            eprintln!("vocs-engine: dropped message after worker protocol violation");
            return;
        }
        let observation = match message {
            WorkerMessage::NativeRef { reference } => {
                let result = self
                    .store
                    .set_native_ref(id, &Value::Object(reference).to_string());
                if let Err(code) = self.checked(result) {
                    eprintln!("vocs-engine: dropped native reference: {code:?}");
                }
                return;
            }
            WorkerMessage::Event { event } => {
                Observation::Transcript(Value::Object(event).to_string())
            }
            WorkerMessage::ApprovalRequested { handle, request }
                if self.config.harness.id == wire::worker::HarnessId::Pi
                    && slot.kind == core::SessionKind::Job
                    && slot.active.as_ref().is_some_and(|a| {
                        a.initial_input.is_none() && a.deferred_finish.is_none()
                    }) =>
            {
                Observation::ApprovalRequested {
                    handle,
                    request: Value::Object(request).to_string(),
                }
            }
            WorkerMessage::TurnFinished {
                attempt_id,
                outcome,
                reason,
            } if slot.active.as_ref().is_some_and(|a| {
                a.id.as_str() == attempt_id
                    && a.initial_input.is_none()
                    && a.deferred_finish.is_none()
            }) =>
            {
                let terminal = match outcome {
                    Finish::Completed => Terminal::Completed,
                    Finish::Cancelled => Terminal::Cancelled,
                    Finish::Failed => Terminal::Failed {
                        reason: reason.unwrap_or_else(|| "worker reported failure".into()),
                    },
                };
                let active = slot.active.as_mut().expect("matched active attempt");
                if slot.closing {
                    active.deferred_finish.get_or_insert(terminal);
                } else if self.observe(id, &active.id, Observation::Finished(terminal)) {
                    slot.active = None;
                }
                return;
            }
            message => {
                let reason = match message {
                    WorkerMessage::ApprovalRequested { .. }
                        if slot.kind == core::SessionKind::Job =>
                    {
                        "worker protocol violation: approval.requested without an active turn"
                    }
                    WorkerMessage::ApprovalRequested { .. } => {
                        "worker protocol violation: approval.requested in a Bot Session"
                    }
                    WorkerMessage::TurnFinished { .. } => {
                        "worker protocol violation: turn.finished does not name the active attempt"
                    }
                    WorkerMessage::Ready { .. } => "worker protocol violation: duplicate ready",
                    WorkerMessage::DoctorResult { .. } => {
                        "worker protocol violation: doctor.result in a Session"
                    }
                    WorkerMessage::Fatal { .. } => "worker reported fatal during a turn",
                    _ => unreachable!("other messages were handled"),
                };
                self.protocol_failed(id, slot, reason);
                return;
            }
        };
        // Transcript also belongs to the Starting attempt, before its input is sent.
        if let Some(active) = &slot.active
            && active.deferred_finish.is_none()
        {
            self.observe(id, &active.id, observation);
        } else {
            eprintln!("vocs-engine: dropped worker observation without an active turn");
        }
    }

    fn closed(&mut self, id: &SessionId, mut slot: Slot, mut closed: Closed) {
        if closed.containment_unavailable {
            self.containment = wire::Readiness::TargetUnavailable;
        }
        slot.closing = true;
        if closed.evidence.overflow {
            eprintln!("vocs-engine: worker cleanup evidence exceeded the output buffer");
        }
        for message in closed.evidence.take() {
            self.message(id, &mut slot, message);
        }
        if let Some(reason) = closed.evidence.fault {
            self.protocol_failed(id, &mut slot, reason);
        }
        if let Some(active) = slot.active.take() {
            if let Some(reason) = closed.startup_failure {
                self.dispatch_failed(id, &active.id, reason);
            } else if active.deferred_finish.is_none_or(|terminal| {
                !self.observe(id, &active.id, Observation::Finished(terminal))
            }) {
                self.channel_lost(id, &active.id);
            }
        }
        let reason = if closed.proven {
            closed.reason
        } else {
            "worker termination could not be proven"
        };
        self.writer_stopped(id, slot.writer, closed.proven, reason);
        if slot.supervisor.thread.join().is_err() {
            eprintln!("vocs-engine: worker supervisor failed");
        }
    }

    fn shutdown(&mut self) {
        self.readiness.cancel();
        let when = SystemTime::now();
        for slot in self.workers.values_mut() {
            slot.stop(when);
        }
        while !self.workers.is_empty() {
            if !self.pump() {
                std::thread::sleep(IDLE);
            }
        }
        self.readiness.shutdown();
    }
}
