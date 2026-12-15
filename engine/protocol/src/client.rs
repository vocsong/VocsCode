use serde::{Deserialize, Serialize};
use vocs_engine_core::{IntentId, MAX_INTENT_CHARS};

use crate::{Decision, ErrorCode, Object, SessionKind, TurnInput, Version, checked_decode};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Request {
    pub v: Version,
    pub request_id: String,
    #[serde(flatten)]
    pub body: RequestBody,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestBody {
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "intent_text"
    )]
    pub intent_id: Option<String>,
    #[serde(flatten)]
    pub operation: Operation,
}

fn intent_text<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Option<String>, D::Error> {
    String::deserialize(de).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", deny_unknown_fields)]
pub enum Operation {
    #[serde(rename = "engine.info")]
    EngineInfo {},
    #[serde(rename = "runner.doctor")]
    RunnerDoctor {
        target: String,
        harness: String,
        auth_route: String,
    },
    #[serde(rename = "session.create")]
    SessionCreate {
        kind: SessionKind,
        #[serde(skip_serializing_if = "Option::is_none")]
        workspace: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        predecessor: Option<String>,
        harness: String,
        target: String,
        auth_route: String,
    },
    #[serde(rename = "session.get")]
    SessionGet { session_id: String },
    #[serde(rename = "session.events")]
    SessionEvents { session_id: String, after_seq: u64 },
    #[serde(rename = "controller.acquire")]
    ControllerAcquire {
        session_id: String,
        controller_generation: u64,
        expected_revision: u64,
    },
    #[serde(rename = "controller.transfer")]
    ControllerTransfer {
        session_id: String,
        controller_generation: u64,
        expected_revision: u64,
        client_id: String,
    },
    #[serde(rename = "controller.release")]
    ControllerRelease {
        session_id: String,
        controller_generation: u64,
        expected_revision: u64,
    },
    #[serde(rename = "turn.submit")]
    TurnSubmit {
        session_id: String,
        controller_generation: u64,
        expected_revision: u64,
        input: TurnInput,
    },
    #[serde(rename = "session.stop")]
    SessionStop {
        session_id: String,
        controller_generation: u64,
        attempt_id: String,
    },
    #[serde(rename = "session.stop_worker")]
    SessionStopWorker {
        session_id: String,
        controller_generation: u64,
        writer: u64,
    },
    #[serde(rename = "approval.decide")]
    ApprovalDecide {
        session_id: String,
        approval_id: String,
        attempt_id: String,
        decision: Decision,
    },
    #[serde(rename = "session.reconcile")]
    SessionReconcile {
        session_id: String,
        controller_generation: u64,
        reason: String,
        writer_stopped: bool,
    },
    #[serde(rename = "operation.get")]
    OperationGet { operation_id: String },
}
impl Operation {
    pub fn mutates(&self) -> bool {
        !matches!(
            self,
            Self::EngineInfo {}
                | Self::RunnerDoctor { .. }
                | Self::SessionGet { .. }
                | Self::SessionEvents { .. }
                | Self::OperationGet { .. }
        )
    }
}
impl Request {
    pub fn decode(line: &[u8]) -> Result<Self, ErrorCode> {
        let request: Self = checked_decode(line)?;
        request.intent()?;
        if request
            .request_id
            .chars()
            .take(MAX_INTENT_CHARS + 1)
            .count()
            > MAX_INTENT_CHARS
        {
            return Err(ErrorCode::InvalidRequest);
        }
        Ok(request)
    }
    pub fn intent(&self) -> Result<Option<IntentId>, ErrorCode> {
        match (&self.body.intent_id, self.body.operation.mutates()) {
            (Some(text), true) => IntentId::new(text.as_str()).map(Some).map_err(Into::into),
            (None, false) => Ok(None),
            _ => Err(ErrorCode::InvalidRequest),
        }
    }
    /// The typed request contains no unordered maps and omits only its correlation ID.
    pub fn canonical(&self) -> Result<String, ErrorCode> {
        #[derive(Serialize)]
        struct Canonical<'a> {
            v: Version,
            #[serde(flatten)]
            body: &'a RequestBody,
        }
        self.intent()?;
        serde_json::to_string(&Canonical {
            v: self.v,
            body: &self.body,
        })
        .map_err(|_| ErrorCode::InvalidRequest)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reply {
    pub v: Version,
    pub request_id: String,
    #[serde(flatten)]
    pub result: ReplyBody,
}
impl Reply {
    pub fn decode(line: &[u8]) -> Result<Self, ErrorCode> {
        checked_decode(line)
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case", deny_unknown_fields)]
pub enum ReplyBody {
    Accepted {
        operation_id: String,
        session_id: String,
        revision: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        controller_generation: Option<u64>,
    },
    Info {
        engine_version: String,
        transport: String,
        capabilities: Vec<String>,
        target: Target,
    },
    Doctor {
        target: String,
        harness: String,
        #[serde(
            deserialize_with = "doctor_checks",
            serialize_with = "encode_doctor_checks"
        )]
        checks: Vec<DoctorCheck>,
        readiness: DoctorReadiness,
    },
    Session {
        snapshot: Box<SessionView>,
    },
    Events {
        events: Vec<EventLine>,
    },
    Operation {
        receipt: ReceiptView,
    },
    Error {
        code: ErrorCode,
        message: String,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Readiness {
    Ready,
    Missing,
    Incompatible,
    SignInNeeded,
    RouteVerified,
    RouteMismatch,
    TargetUnavailable,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadinessState {
    Fresh,
    Stale,
    Running,
    Never,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DoctorReadiness {
    pub state: ReadinessState,
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub checked_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Target {
    pub os: String,
    pub arch: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckName {
    StateDirectory,
    Store,
    WorkerProgram,
    Containment,
    Harness,
    #[serde(rename = "route.claude-code")]
    ClaudeCode,
    #[serde(rename = "route.antigravity")]
    Antigravity,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DoctorCheck {
    pub name: CheckName,
    pub status: Readiness,
    /// Caller supplies sanitized detail, never account names, private paths or secrets.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth: Option<crate::worker::RouteAuth>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

fn doctor_checks<'de, D: serde::Deserializer<'de>>(de: D) -> Result<Vec<DoctorCheck>, D::Error> {
    let checks = Vec::<DoctorCheck>::deserialize(de)?;
    if !ordered_checks(&checks) {
        return Err(serde::de::Error::custom("invalid doctor check order"));
    }
    Ok(checks)
}

fn encode_doctor_checks<S: serde::Serializer>(
    checks: &[DoctorCheck],
    ser: S,
) -> Result<S::Ok, S::Error> {
    if !ordered_checks(checks) {
        return Err(serde::ser::Error::custom("invalid doctor check order"));
    }
    checks.serialize(ser)
}

fn ordered_checks(checks: &[DoctorCheck]) -> bool {
    use CheckName::*;
    let Some((local, routes)) = checks.split_at_checked(5) else {
        return false;
    };
    local.iter().map(|check| check.name).eq([
        StateDirectory,
        Store,
        WorkerProgram,
        Containment,
        Harness,
    ]) && local.iter().all(|check| check.auth.is_none())
        && local.iter().all(|check| check.version.is_none())
        && routes.len() <= crate::worker::MAX_DOCTOR_ROUTES
        && routes
            .iter()
            .all(|check| matches!(check.name, ClaudeCode | Antigravity))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReceiptView {
    pub operation_id: String,
    pub session_id: String,
    pub revision: u64,
    pub controller_generation: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionView {
    pub session_id: String,
    pub kind: SessionKind,
    pub workspace: Option<String>,
    pub predecessor: Option<String>,
    pub successor: Option<String>,
    pub writer: WriterView,
    pub revision: u64,
    pub seq: u64,
    pub controller: Option<String>,
    pub controller_generation: u64,
    pub attempt: Option<AttemptView>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WriterView {
    Absent {},
    Live { writer: u64, stop_requested: bool },
    Unproven { writer: u64, reason: String },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AttemptView {
    pub attempt_id: String,
    pub phase: PhaseView,
    pub stop_requested: bool,
    pub pending_approval: Option<ApprovalView>,
    pub outcome: Option<OutcomeView>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApprovalView {
    pub approval_id: String,
    pub request: Object,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PhaseView {
    Admitted,
    Starting,
    Running,
    AwaitingApproval,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum OutcomeView {
    Completed {},
    Failed {
        reason: String,
    },
    Cancelled {},
    Unknown {},
    Interrupted {
        reason: String,
        writer_stopped: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EventLine {
    pub v: Version,
    pub session_id: String,
    pub seq: u64,
    pub revision: u64,
    pub ts_ms: u64,
    pub actor: ActorView,
    pub kind: String,
    pub data: Object,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ActorView {
    Client { id: String },
    Worker { id: String },
    Engine { id: () },
}

impl EventLine {
    pub fn decode(line: &[u8]) -> Result<Self, ErrorCode> {
        checked_decode(line)
    }
}

impl EventLine {
    /// Expose persisted facts without exposing the worker's private approval handle.
    pub fn from_core(
        session: &vocs_engine_core::SessionId,
        event: &vocs_engine_core::Event,
    ) -> Result<Self, ErrorCode> {
        use serde_json::json;
        use vocs_engine_core::{Actor, EventKind::*, Phase, Terminal};
        let actor = match &event.actor {
            Actor::Client(id) => ActorView::Client {
                id: id.as_str().into(),
            },
            Actor::Worker(id) => ActorView::Worker {
                id: id.as_str().into(),
            },
            Actor::Engine => ActorView::Engine { id: () },
        };
        let (kind, data) = match &event.kind {
            WriterStarted { writer } => ("writer.started", json!({"writer": writer})),
            WriterStopRequested { writer } => ("writer.stop_requested", json!({"writer": writer})),
            WriterStopped {
                writer,
                proven,
                reason,
            } => (
                "writer.stopped",
                json!({"writer": writer, "proven": proven, "reason": reason}),
            ),
            WriterReportIgnored {
                writer,
                proven,
                reason,
            } => (
                "writer.report_ignored",
                json!({"writer": writer, "proven": proven, "reason": reason}),
            ),
            WriterReconciled { reason } => ("writer.reconciled", json!({"reason": reason})),
            SessionCreated {
                kind,
                workspace,
                predecessor,
            } => (
                "session.created",
                json!({
                    "kind": match kind { vocs_engine_core::SessionKind::Bot => SessionKind::Bot, vocs_engine_core::SessionKind::Job => SessionKind::Job },
                    "workspace": workspace, "predecessor": predecessor.as_ref().map(vocs_engine_core::SessionId::as_str),
                }),
            ),
            Superseded { successor } => (
                "session.superseded",
                json!({"successor": successor.as_str()}),
            ),
            ControlChanged {
                controller,
                generation,
            } => (
                "control.changed",
                json!({"controller": controller.as_ref().map(vocs_engine_core::ClientId::as_str), "generation": generation}),
            ),
            TurnAdmitted { attempt, input } => (
                "turn.admitted",
                json!({"attempt_id": attempt.as_str(), "input": {"text": input}}),
            ),
            PhaseChanged { attempt, phase } => (
                "attempt.phase",
                json!({"attempt_id": attempt.as_str(), "phase": match phase {
                    Phase::Admitted => PhaseView::Admitted, Phase::Starting => PhaseView::Starting,
                    Phase::Running => PhaseView::Running, Phase::AwaitingApproval => PhaseView::AwaitingApproval,
                }}),
            ),
            Transcript { attempt, payload } => (
                "transcript",
                json!({"attempt_id": attempt.as_str(), "event": opaque_object(payload)?}),
            ),
            ApprovalOpened { attempt, approval } => (
                "approval.requested",
                json!({"approval_id": approval.id.as_str(), "attempt_id": attempt.as_str(), "request": opaque_object(&approval.request)?}),
            ),
            ApprovalDecided {
                attempt,
                approval,
                decision,
            } => (
                "approval.decided",
                json!({"attempt_id": attempt.as_str(), "approval_id": approval.as_str(), "decision": match decision {
                    vocs_engine_core::Decision::AllowOnce => Decision::AllowOnce,
                    vocs_engine_core::Decision::Deny => Decision::Deny,
                }}),
            ),
            StopRequested { attempt, receipt } => (
                "stop.requested",
                json!({"attempt_id": attempt.as_str(), "operation_id": receipt.operation_id.as_str()}),
            ),
            OutcomeObserved { attempt, outcome } => (
                "attempt.finished",
                match outcome {
                    Terminal::Completed => {
                        json!({"attempt_id": attempt.as_str(), "outcome": "completed", "reason": null})
                    }
                    Terminal::Failed { reason } => {
                        json!({"attempt_id": attempt.as_str(), "outcome": "failed", "reason": reason})
                    }
                    Terminal::Cancelled => {
                        json!({"attempt_id": attempt.as_str(), "outcome": "cancelled", "reason": null})
                    }
                },
            ),
            ChannelLost {
                attempt,
                generation,
                reason,
            } => (
                "attempt.unknown",
                json!({"attempt_id": attempt.as_str(), "generation": generation, "reason": reason}),
            ),
            Reconciled {
                attempt,
                reason,
                writer_stopped,
            } => (
                "attempt.reconciled",
                json!({"attempt_id": attempt.as_str(), "reason": reason, "writer_stopped": writer_stopped}),
            ),
        };
        let serde_json::Value::Object(data) = data else {
            return Err(ErrorCode::InvalidRequest);
        };
        Ok(Self {
            v: Version,
            session_id: session.as_str().into(),
            seq: event.seq,
            revision: event.revision,
            ts_ms: event.ts_ms,
            actor,
            kind: kind.into(),
            data,
        })
    }
}

fn opaque_object(raw: &str) -> Result<Object, ErrorCode> {
    serde_json::from_str(raw).map_err(|_| ErrorCode::InvalidRequest)
}
