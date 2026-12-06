//! Pure session reducer. Authenticate clients and validate runner evidence outside this crate.
//! Persist events and receipts atomically before executing any effects.

macro_rules! id {
    ($($name:ident),+) => {$(
        #[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name(String);
        impl $name { pub fn as_str(&self) -> &str { &self.0 } }
        impl From<String> for $name { fn from(value: String) -> Self { Self(value) } }
        impl From<&str> for $name { fn from(value: &str) -> Self { Self(value.into()) } }
    )+};
}
id!(SessionId, OperationId, ApprovalId, AttemptId, ClientId);

pub const MAX_INTENT_CHARS: usize = 200;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct IntentId(String);
impl IntentId {
    pub fn new(value: impl Into<String>) -> Result<Self, Error> {
        let value = value.into();
        match value.chars().take(MAX_INTENT_CHARS + 1).count() {
            0 => Err(Error::InvalidRequest),
            n if n > MAX_INTENT_CHARS => Err(Error::LimitExceeded),
            _ => Ok(Self(value)),
        }
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdKind {
    Session,
    Operation,
    Approval,
    Attempt,
}

/// The caller supplies distinct identifiers for each kind.
pub trait Ids {
    fn next(&mut self, kind: IdKind) -> String;
}

pub struct Context<'a> {
    pub ids: &'a mut dyn Ids,
    pub now_ms: u64,
    pub limits: Limits,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Counts admitted turns. Stop, approval and recovery must remain available at the cap.
    pub max_operations: u64,
    pub max_input_bytes: usize,
    pub max_intent_chars: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            max_operations: 4096,
            max_input_bytes: 1024 * 1024,
            max_intent_chars: MAX_INTENT_CHARS,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    UnsupportedProtocol,
    NotAuthorized,
    StaleController,
    RevisionConflict,
    IntentPayloadConflict,
    InvalidState,
    InvalidApproval,
    StaleAttempt,
    NotFound,
    InvalidRequest,
    LimitExceeded,
    WorkspaceBusy,
    RecoveryRequired,
    RunnerUnavailable,
    SignInRequired,
    AuthRouteMismatch,
    AuthRouteUnknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionKind {
    Bot,
    Job,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Phase {
    Admitted,
    Starting,
    Running,
    AwaitingApproval,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    AllowOnce,
    Deny,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Terminal {
    Completed,
    Failed { reason: String },
    Cancelled,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    Failed {
        reason: String,
    },
    Cancelled,
    Unknown,
    Interrupted {
        reason: String,
        writer_stopped: bool,
    },
}
impl From<Terminal> for Outcome {
    fn from(value: Terminal) -> Self {
        match value {
            Terminal::Completed => Self::Completed,
            Terminal::Failed { reason } => Self::Failed { reason },
            Terminal::Cancelled => Self::Cancelled,
        }
    }
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Access {
    pub view: bool,
    pub control: bool,
    pub approve: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Approval {
    pub id: ApprovalId,
    pub handle: String,
    /// Opaque normalized request JSON.
    pub request: String,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attempt {
    pub id: AttemptId,
    pub phase: Phase,
    pub stop_requested: Option<Receipt>,
    pub pending_approval: Option<Approval>,
    pub outcome: Option<Outcome>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Snapshot {
    pub id: SessionId,
    pub kind: SessionKind,
    pub workspace: Option<String>,
    pub predecessor: Option<SessionId>,
    pub revision: u64,
    pub seq: u64,
    pub controller: Option<ClientId>,
    pub generation: u64,
    pub attempt: Option<Attempt>,
    pub admitted_turns: u64,
    /// Reconciled attempts still awaiting possible late terminal evidence.
    pub reconciled: std::collections::BTreeSet<AttemptId>,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Session(Snapshot);
impl Session {
    /// A predecessor must be looked up and authorized by the caller before creation.
    pub fn create(
        kind: SessionKind,
        workspace: Option<String>,
        predecessor: Option<&Session>,
        ids: &mut dyn Ids,
    ) -> Result<Self, Error> {
        match (kind, workspace.as_deref(), predecessor) {
            (SessionKind::Bot, None, None) => {}
            (SessionKind::Job, Some(workspace), prior) if !workspace.is_empty() => {
                if let Some(prior) = prior {
                    if prior.0.kind != SessionKind::Job
                        || prior.0.workspace.as_deref() != Some(workspace)
                    {
                        return Err(Error::InvalidRequest);
                    }
                    if blocks_workspace(prior) {
                        return Err(Error::WorkspaceBusy);
                    }
                }
            }
            _ => return Err(Error::InvalidRequest),
        }
        Ok(Self(Snapshot {
            id: ids.next(IdKind::Session).into(),
            kind,
            workspace,
            predecessor: predecessor.map(|prior| prior.0.id.clone()),
            revision: 0,
            seq: 0,
            controller: None,
            generation: 0,
            attempt: None,
            admitted_turns: 0,
            reconciled: Default::default(),
        }))
    }
    pub fn snapshot(&self) -> &Snapshot {
        &self.0
    }
}
impl From<Session> for Snapshot {
    fn from(value: Session) -> Self {
        value.0
    }
}
impl From<Snapshot> for Session {
    fn from(value: Snapshot) -> Self {
        Self(value)
    }
}

pub fn blocks_workspace(session: &Session) -> bool {
    session.0.attempt.as_ref().is_some_and(|a| {
        matches!(
            a.outcome,
            None | Some(
                Outcome::Unknown
                    | Outcome::Interrupted {
                        writer_stopped: false,
                        ..
                    }
            )
        )
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Receipt {
    pub operation_id: OperationId,
    pub session_id: SessionId,
    pub revision: u64,
    pub generation: u64,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredOperation {
    pub canonical: String,
    pub receipt: Receipt,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transition {
    pub events: Vec<Event>,
    pub receipt: Option<Receipt>,
    pub effects: Vec<Effect>,
    pub is_new: bool,
}
impl Transition {
    fn retry(receipt: &Receipt) -> Self {
        Self {
            events: vec![],
            receipt: Some(receipt.clone()),
            effects: vec![],
            is_new: false,
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Effect {
    Dispatch {
        attempt: AttemptId,
        input: String,
    },
    DeliverDecision {
        attempt: AttemptId,
        handle: String,
        decision: Decision,
    },
    RequestStop {
        attempt: AttemptId,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Acquire {
        generation: u64,
        expected_revision: u64,
    },
    Transfer {
        generation: u64,
        expected_revision: u64,
        to: ClientId,
    },
    Release {
        generation: u64,
        expected_revision: u64,
    },
    Submit {
        generation: u64,
        expected_revision: u64,
        input: String,
    },
    Stop {
        generation: u64,
    },
    DecideApproval {
        approval: ApprovalId,
        attempt: AttemptId,
        decision: Decision,
    },
    Reconcile {
        generation: u64,
        reason: String,
        writer_stopped: bool,
    },
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Observation {
    Starting,
    Running,
    DispatchFailed { reason: String },
    Transcript(String),
    ApprovalRequested { handle: String, request: String },
    Finished(Terminal),
}
pub enum Input<'a> {
    Client {
        client: &'a ClientId,
        access: Access,
        intent: &'a IntentId,
        canonical: &'a str,
        command: Command,
        /// Looked up by the caller using this client and intent, across Sessions.
        stored: Option<&'a StoredOperation>,
    },
    Worker {
        attempt: &'a AttemptId,
        observation: Observation,
    },
    ChannelLost {
        attempt: &'a AttemptId,
    },
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Actor {
    Client(ClientId),
    Worker(AttemptId),
    Engine,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Event {
    pub seq: u64,
    pub revision: u64,
    pub actor: Actor,
    pub ts_ms: u64,
    pub kind: EventKind,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EventKind {
    ControlChanged {
        controller: Option<ClientId>,
        generation: u64,
    },
    TurnAdmitted {
        attempt: AttemptId,
    },
    PhaseChanged {
        attempt: AttemptId,
        phase: Phase,
    },
    Transcript {
        attempt: AttemptId,
        payload: String,
    },
    ApprovalOpened {
        attempt: AttemptId,
        approval: Approval,
    },
    ApprovalDecided {
        attempt: AttemptId,
        approval: ApprovalId,
        decision: Decision,
    },
    StopRequested {
        attempt: AttemptId,
        receipt: Receipt,
    },
    OutcomeObserved {
        attempt: AttemptId,
        outcome: Terminal,
    },
    ChannelLost {
        attempt: AttemptId,
        generation: u64,
    },
    Reconciled {
        attempt: AttemptId,
        reason: String,
        writer_stopped: bool,
    },
}
impl EventKind {
    fn changes_revision(&self) -> bool {
        !matches!(self, Self::PhaseChanged { .. } | Self::Transcript { .. })
    }
}

pub fn decide(session: &Session, input: Input<'_>, ctx: Context<'_>) -> Result<Transition, Error> {
    let s = &session.0;
    let (actor, kind, receipt, effects) = match input {
        Input::Client {
            client,
            access,
            intent,
            canonical,
            command,
            stored,
        } => {
            require(access.view, Error::NotAuthorized)?;
            if let Some(stored) = stored {
                return if stored.canonical == canonical {
                    Ok(Transition::retry(&stored.receipt))
                } else {
                    Err(Error::IntentPayloadConflict)
                };
            }
            let revision = next(s.revision)?;
            let mut receipt = Receipt {
                operation_id: ctx.ids.next(IdKind::Operation).into(),
                session_id: s.id.clone(),
                revision,
                generation: s.generation,
            };
            let (kind, effect) = match command {
                Command::Acquire {
                    generation,
                    expected_revision,
                } => {
                    require(access.control, Error::NotAuthorized)?;
                    require(generation == s.generation, Error::StaleController)?;
                    require(expected_revision == s.revision, Error::RevisionConflict)?;
                    receipt.generation = next(s.generation)?;
                    (
                        EventKind::ControlChanged {
                            controller: Some(client.clone()),
                            generation: receipt.generation,
                        },
                        None,
                    )
                }
                Command::Transfer {
                    generation,
                    expected_revision,
                    to,
                } => {
                    controller(s, client, access, generation)?;
                    require(expected_revision == s.revision, Error::RevisionConflict)?;
                    receipt.generation = next(s.generation)?;
                    (
                        EventKind::ControlChanged {
                            controller: Some(to),
                            generation: receipt.generation,
                        },
                        None,
                    )
                }
                Command::Release {
                    generation,
                    expected_revision,
                } => {
                    controller(s, client, access, generation)?;
                    require(expected_revision == s.revision, Error::RevisionConflict)?;
                    (
                        EventKind::ControlChanged {
                            controller: None,
                            generation: s.generation,
                        },
                        None,
                    )
                }
                Command::Submit {
                    generation,
                    expected_revision,
                    input,
                } => {
                    controller(s, client, access, generation)?;
                    require(expected_revision == s.revision, Error::RevisionConflict)?;
                    if blocks_workspace(session) {
                        return Err(if s.attempt.as_ref().is_some_and(|a| a.outcome.is_some()) {
                            Error::RecoveryRequired
                        } else {
                            Error::InvalidState
                        });
                    }
                    require(!input.is_empty(), Error::InvalidRequest)?;
                    require(
                        s.admitted_turns < ctx.limits.max_operations
                            && input.len() <= ctx.limits.max_input_bytes
                            && intent.as_str().chars().count() <= ctx.limits.max_intent_chars,
                        Error::LimitExceeded,
                    )?;
                    let attempt: AttemptId = ctx.ids.next(IdKind::Attempt).into();
                    (
                        EventKind::TurnAdmitted {
                            attempt: attempt.clone(),
                        },
                        Some(Effect::Dispatch { attempt, input }),
                    )
                }
                Command::Stop { generation } => {
                    controller(s, client, access, generation)?;
                    let a = s.attempt.as_ref().ok_or(Error::InvalidState)?;
                    if let Some(receipt) = &a.stop_requested {
                        return Ok(Transition::retry(receipt));
                    }
                    require(a.outcome.is_none(), Error::InvalidState)?;
                    (
                        EventKind::StopRequested {
                            attempt: a.id.clone(),
                            receipt: receipt.clone(),
                        },
                        Some(Effect::RequestStop {
                            attempt: a.id.clone(),
                        }),
                    )
                }
                Command::DecideApproval {
                    approval,
                    attempt,
                    decision,
                } => {
                    require(access.approve, Error::NotAuthorized)?;
                    let a = s
                        .attempt
                        .as_ref()
                        .filter(|a| a.id == attempt && a.outcome.is_none())
                        .ok_or(Error::InvalidApproval)?;
                    let pending = a
                        .pending_approval
                        .as_ref()
                        .filter(|p| p.id == approval)
                        .ok_or(Error::InvalidApproval)?;
                    (
                        EventKind::ApprovalDecided {
                            attempt: attempt.clone(),
                            approval,
                            decision,
                        },
                        Some(Effect::DeliverDecision {
                            attempt,
                            handle: pending.handle.clone(),
                            decision,
                        }),
                    )
                }
                Command::Reconcile {
                    generation,
                    reason,
                    writer_stopped,
                } => {
                    controller(s, client, access, generation)?;
                    let a = s
                        .attempt
                        .as_ref()
                        .filter(|a| a.outcome == Some(Outcome::Unknown))
                        .ok_or(Error::InvalidState)?;
                    require(!reason.trim().is_empty(), Error::InvalidRequest)?;
                    (
                        EventKind::Reconciled {
                            attempt: a.id.clone(),
                            reason,
                            writer_stopped,
                        },
                        None,
                    )
                }
            };
            (
                Actor::Client(client.clone()),
                kind,
                Some(receipt),
                effect.into_iter().collect(),
            )
        }
        Input::Worker {
            attempt,
            observation,
        } => (
            Actor::Worker(attempt.clone()),
            observe(s, attempt, observation, ctx.ids)?,
            None,
            vec![],
        ),
        Input::ChannelLost { attempt } => {
            let a = current(s, attempt)?;
            require(a.outcome.is_none(), Error::InvalidState)?;
            (
                Actor::Engine,
                EventKind::ChannelLost {
                    attempt: attempt.clone(),
                    generation: next(s.generation)?,
                },
                None,
                vec![],
            )
        }
    };
    let revision = if kind.changes_revision() {
        next(s.revision)?
    } else {
        s.revision
    };
    let event = Event {
        seq: next(s.seq)?,
        revision,
        actor,
        ts_ms: ctx.now_ms,
        kind,
    };
    Ok(Transition {
        events: vec![event],
        receipt,
        effects,
        is_new: true,
    })
}

fn require(ok: bool, error: Error) -> Result<(), Error> {
    if ok { Ok(()) } else { Err(error) }
}
fn next(value: u64) -> Result<u64, Error> {
    value.checked_add(1).ok_or(Error::InvalidState)
}
fn controller(
    s: &Snapshot,
    client: &ClientId,
    access: Access,
    generation: u64,
) -> Result<(), Error> {
    require(access.control, Error::NotAuthorized)?;
    require(
        s.controller.as_ref() == Some(client) && s.generation == generation,
        Error::StaleController,
    )
}
fn current<'a>(s: &'a Snapshot, attempt: &AttemptId) -> Result<&'a Attempt, Error> {
    s.attempt
        .as_ref()
        .filter(|a| &a.id == attempt)
        .ok_or(Error::StaleAttempt)
}
fn observe(
    s: &Snapshot,
    attempt: &AttemptId,
    observation: Observation,
    ids: &mut dyn Ids,
) -> Result<EventKind, Error> {
    let attempt = attempt.clone();
    if s.reconciled.contains(&attempt)
        && let Observation::Finished(outcome) = observation
    {
        return Ok(EventKind::OutcomeObserved { attempt, outcome });
    }
    let a = current(s, &attempt)?;
    match observation {
        Observation::Finished(outcome)
            if a.outcome == Some(Outcome::Unknown)
                || (a.outcome.is_none()
                    && matches!(a.phase, Phase::Running | Phase::AwaitingApproval)) =>
        {
            Ok(EventKind::OutcomeObserved { attempt, outcome })
        }
        _ if a.outcome.is_some() => Err(Error::InvalidState),
        Observation::Starting if a.phase == Phase::Admitted => Ok(EventKind::PhaseChanged {
            attempt,
            phase: Phase::Starting,
        }),
        Observation::Running if a.phase == Phase::Starting => Ok(EventKind::PhaseChanged {
            attempt,
            phase: Phase::Running,
        }),
        Observation::DispatchFailed { reason }
            if matches!(a.phase, Phase::Admitted | Phase::Starting) =>
        {
            Ok(EventKind::OutcomeObserved {
                attempt,
                outcome: Terminal::Failed { reason },
            })
        }
        Observation::Transcript(payload)
            if matches!(
                a.phase,
                Phase::Starting | Phase::Running | Phase::AwaitingApproval
            ) =>
        {
            Ok(EventKind::Transcript { attempt, payload })
        }
        Observation::ApprovalRequested { handle, request }
            if a.phase == Phase::Running && a.stop_requested.is_none() =>
        {
            Ok(EventKind::ApprovalOpened {
                attempt,
                approval: Approval {
                    id: ids.next(IdKind::Approval).into(),
                    handle,
                    request,
                },
            })
        }
        _ => Err(Error::InvalidState),
    }
}

/// Fold stored facts, not requests. The store supplies events in stream order.
pub fn apply(session: &mut Session, event: &Event) {
    let s = &mut session.0;
    s.seq = event.seq;
    s.revision = event.revision;
    match &event.kind {
        EventKind::ControlChanged {
            controller,
            generation,
        } => {
            s.controller.clone_from(controller);
            s.generation = *generation;
        }
        EventKind::TurnAdmitted { attempt } => {
            s.admitted_turns = s.admitted_turns.saturating_add(1);
            s.attempt = Some(Attempt {
                id: attempt.clone(),
                phase: Phase::Admitted,
                stop_requested: None,
                pending_approval: None,
                outcome: None,
            });
        }
        EventKind::PhaseChanged { attempt, phase } => patch(s, attempt, |a| a.phase = *phase),
        EventKind::Transcript { .. } => {}
        EventKind::ApprovalOpened { attempt, approval } => patch(s, attempt, |a| {
            a.phase = Phase::AwaitingApproval;
            a.pending_approval = Some(approval.clone());
        }),
        EventKind::ApprovalDecided { attempt, .. } => patch(s, attempt, close_approval),
        EventKind::StopRequested { attempt, receipt } => patch(s, attempt, |a| {
            a.stop_requested = Some(receipt.clone());
            close_approval(a);
        }),
        EventKind::OutcomeObserved { attempt, outcome } => {
            s.reconciled.remove(attempt);
            patch(s, attempt, |a| finish(a, outcome.clone().into()));
        }
        EventKind::ChannelLost {
            attempt,
            generation,
        } => {
            s.controller = None;
            s.generation = *generation;
            patch(s, attempt, |a| finish(a, Outcome::Unknown));
        }
        EventKind::Reconciled {
            attempt,
            reason,
            writer_stopped,
        } => {
            s.reconciled.insert(attempt.clone());
            patch(s, attempt, |a| {
                finish(
                    a,
                    Outcome::Interrupted {
                        reason: reason.clone(),
                        writer_stopped: *writer_stopped,
                    },
                )
            });
        }
    }
}

fn patch(s: &mut Snapshot, attempt: &AttemptId, f: impl FnOnce(&mut Attempt)) {
    if let Some(a) = s.attempt.as_mut().filter(|a| &a.id == attempt) {
        f(a);
    }
}
fn close_approval(a: &mut Attempt) {
    if a.pending_approval.take().is_some() {
        a.phase = Phase::Running;
    }
}
fn finish(a: &mut Attempt, outcome: Outcome) {
    close_approval(a);
    a.outcome = Some(outcome);
}
