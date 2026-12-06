use serde::{Deserialize, Serialize};
use vocs_engine_core::IntentId;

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
    },
    Doctor {
        target: String,
        harness: String,
        readiness: Readiness,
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
    RuntimeMissing,
    Incompatible,
    SignInRequired,
    RouteMismatch,
    TargetUnavailable,
    Unknown,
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
    pub revision: u64,
    pub seq: u64,
    pub controller: Option<String>,
    pub controller_generation: u64,
    pub attempt: Option<AttemptView>,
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
    pub kind: String,
    pub data: Object,
}
impl EventLine {
    pub fn decode(line: &[u8]) -> Result<Self, ErrorCode> {
        checked_decode(line)
    }
}
