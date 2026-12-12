//! Worker messages are framed as one bounded UTF-8 JSON object followed by LF.
use crate::{
    Decision, ErrorCode, Object, Readiness, SessionKind, TurnInput, VERSION, Version, line_body,
};

pub const MAX_DOCTOR_ROUTES: usize = 8;
use serde::{Deserialize, Deserializer, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Line<M> {
    v: Version,
    #[serde(flatten)]
    message: M,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum EngineMessage {
    #[serde(rename = "start")]
    Start(Box<Start>),
    #[serde(rename = "turn")]
    Turn {
        attempt_id: String,
        input: TurnInput,
    },
    #[serde(rename = "approval.decision")]
    /// The worker ignores a withdrawn handle; never-issued and already-decided handles are errors.
    ApprovalDecision { handle: String, outcome: Decision },
    #[serde(rename = "stop")]
    Stop {},
    #[serde(rename = "doctor")]
    Doctor {
        cwd: String,
        routes: Vec<RouteProbe>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RouteName {
    ClaudeCode,
    Antigravity,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RouteProbe {
    pub route: RouteName,
    #[serde(deserialize_with = "nullable")]
    pub binary: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteAuth {
    Subscription,
    ApiKey,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RouteReadiness {
    pub route: RouteName,
    pub status: Readiness,
    #[serde(deserialize_with = "nullable")]
    pub auth: Option<RouteAuth>,
    #[serde(deserialize_with = "nullable")]
    pub version: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Start {
    pub session: WorkerSession,
    pub harness: Harness,
    pub paths: Paths,
    #[serde(deserialize_with = "nullable")]
    pub native_ref: Option<Object>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkerSession {
    pub id: String,
    pub kind: SessionKind,
    #[serde(deserialize_with = "nullable")]
    pub workspace: Option<String>,
    pub permission_mode: PermissionMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    Ask,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HarnessId {
    Pi,
    #[serde(rename = "claude-code")]
    ClaudeCode,
    Antigravity,
}
impl HarnessId {
    pub fn name(self) -> &'static str {
        match self {
            Self::Pi => "pi",
            Self::ClaudeCode => "claude-code",
            Self::Antigravity => "antigravity",
        }
    }
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Runtime {
    Sdk,
    Cli,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Harness {
    pub id: HarnessId,
    pub runtime: Runtime,
    pub model: Model,
    pub sdk: String,
    pub profile: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Model {
    pub provider: String,
    pub model: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Paths {
    pub resources: String,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", deny_unknown_fields)]
pub enum WorkerMessage {
    #[serde(rename = "ready")]
    Ready {
        adapter: Adapter,
        versions: Versions,
    },
    #[serde(rename = "event")]
    Event { event: Object },
    #[serde(rename = "approval.requested")]
    /// The worker denies bot and typed-input/choice requests locally without emitting a line.
    ApprovalRequested { handle: String, request: Object },
    #[serde(rename = "native_ref")]
    NativeRef {
        #[serde(rename = "ref")]
        reference: Object,
    },
    #[serde(rename = "turn.finished")]
    TurnFinished {
        attempt_id: String,
        outcome: Finish,
        #[serde(deserialize_with = "nullable")]
        reason: Option<String>,
    },
    #[serde(rename = "doctor.result")]
    DoctorResult { routes: Vec<RouteReadiness> },
    #[serde(rename = "fatal")]
    Fatal { code: FatalCode, message: String },
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Adapter {
    pub id: String,
    pub runtime: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Versions {
    pub worker: String,
    pub node: String,
    #[serde(deserialize_with = "nullable")]
    pub harness: Option<String>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Finish {
    Completed,
    Failed,
    Cancelled,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum FatalCode {
    InvalidMessage,
    UnsupportedProtocol,
    Unsupported,
    AdapterStartFailed,
    Internal,
}

// Unlike bare Option fields, a nullable field still has to be present.
fn nullable<'de, D: Deserializer<'de>, T: Deserialize<'de>>(de: D) -> Result<Option<T>, D::Error> {
    Option::deserialize(de)
}

fn absolute(path: &str) -> bool {
    let b = path.as_bytes();
    path.starts_with('/')
        || path.starts_with("\\\\")
        || matches!(b, [letter, b':', b'/' | b'\\', ..] if letter.is_ascii_alphabetic())
}

impl EngineMessage {
    fn validate(&self) -> Result<(), ErrorCode> {
        let valid = match self {
            Self::Start(start) => {
                let workspace = match (start.session.kind, &start.session.workspace) {
                    (SessionKind::Bot, None) => true,
                    (SessionKind::Job, Some(path)) => absolute(path),
                    _ => false,
                };
                workspace
                    && [
                        &start.harness.sdk,
                        &start.harness.profile,
                        &start.paths.resources,
                        &start.paths.state,
                    ]
                    .iter()
                    .all(|path| absolute(path))
            }
            Self::Doctor { cwd, routes } => {
                let path = |value: &str| absolute(value) && !value.contains('\0');
                path(cwd)
                    && routes.len() <= MAX_DOCTOR_ROUTES
                    && routes
                        .iter()
                        .all(|route| route.binary.as_deref().is_none_or(path))
            }
            Self::Turn { input, .. } => !input.text.is_empty(),
            _ => true,
        };
        if valid {
            Ok(())
        } else {
            Err(ErrorCode::InvalidRequest)
        }
    }
}

fn decode<M: serde::de::DeserializeOwned>(line: &[u8]) -> Result<M, ErrorCode> {
    let body = line_body(line, true)?;
    let fields: Object = serde_json::from_slice(body).map_err(|_| ErrorCode::InvalidRequest)?;
    let version = fields.get("v").ok_or(ErrorCode::InvalidRequest)?;
    if version.as_u64() != Some(VERSION) {
        return Err(ErrorCode::UnsupportedProtocol);
    }
    if !fields.keys().take(2).map(String::as_str).eq(["v", "type"]) {
        return Err(ErrorCode::InvalidRequest);
    }
    // Deserialize the original bytes so duplicate keys are still visible to the typed codec.
    serde_json::from_slice::<Line<M>>(body)
        .map(|line| line.message)
        .map_err(|_| ErrorCode::InvalidRequest)
}

pub fn decode_engine(line: &[u8]) -> Result<EngineMessage, ErrorCode> {
    let msg: EngineMessage = decode(line)?;
    msg.validate()?;
    Ok(msg)
}
pub fn decode_worker(line: &[u8]) -> Result<WorkerMessage, ErrorCode> {
    let message = decode(line)?;
    validate_worker(&message)?;
    Ok(message)
}

fn validate_worker(message: &WorkerMessage) -> Result<(), ErrorCode> {
    if matches!(message, WorkerMessage::DoctorResult { routes } if routes.len() > MAX_DOCTOR_ROUTES)
    {
        return Err(ErrorCode::InvalidRequest);
    }
    Ok(())
}

/// Tracks the shared start/ready/turn ordering of a worker connection.
/// The worker host owns approval-handle disposition and adapter shutdown.
#[derive(Debug, Default)]
pub struct EngineDecoder {
    kind: Option<SessionKind>,
    ready: bool,
    active_attempt: Option<String>,
    doctor: Option<Vec<RouteName>>,
    doctor_replied: bool,
}
impl EngineDecoder {
    pub fn decode(&mut self, line: &[u8]) -> Result<EngineMessage, ErrorCode> {
        let msg = decode_engine(line)?;
        if self.doctor.is_some() {
            return Err(ErrorCode::InvalidRequest);
        }
        match &msg {
            EngineMessage::Doctor { routes, .. } if self.kind.is_none() => {
                self.doctor = Some(routes.iter().map(|entry| entry.route).collect());
            }
            EngineMessage::Start(start) if self.kind.is_none() => {
                self.kind = Some(start.session.kind)
            }
            EngineMessage::Turn { attempt_id, .. }
                if self.ready && self.active_attempt.is_none() =>
            {
                self.active_attempt = Some(attempt_id.clone())
            }
            EngineMessage::ApprovalDecision { .. } if self.ready => {}
            EngineMessage::Stop {} if self.kind.is_some() => {}
            _ => return Err(ErrorCode::InvalidRequest),
        }
        Ok(msg)
    }

    /// Observe the outbound worker line before accepting any dependent inbound line.
    pub fn observe(&mut self, message: &WorkerMessage) -> Result<(), ErrorCode> {
        if let Some(expected) = &self.doctor {
            if let WorkerMessage::DoctorResult { routes } = message
                && !self.doctor_replied
                && routes
                    .iter()
                    .map(|entry| entry.route)
                    .eq(expected.iter().copied())
            {
                self.doctor_replied = true;
                return Ok(());
            }
            return Err(ErrorCode::InvalidRequest);
        }
        match message {
            WorkerMessage::DoctorResult { .. } => return Err(ErrorCode::InvalidRequest),
            WorkerMessage::Ready { .. } if self.kind.is_some() && !self.ready => self.ready = true,
            WorkerMessage::TurnFinished { attempt_id, .. }
                if self.active_attempt.as_ref() == Some(attempt_id) =>
            {
                self.active_attempt = None
            }
            WorkerMessage::ApprovalRequested { .. }
                if self.kind == Some(SessionKind::Job) && self.active_attempt.is_some() => {}
            WorkerMessage::Ready { .. }
            | WorkerMessage::TurnFinished { .. }
            | WorkerMessage::ApprovalRequested { .. } => return Err(ErrorCode::InvalidRequest),
            _ => {}
        }
        Ok(())
    }
}

pub fn encode_engine(message: &EngineMessage) -> Result<Vec<u8>, ErrorCode> {
    message.validate()?;
    encode(message)
}

pub fn encode_worker(message: &WorkerMessage) -> Result<Vec<u8>, ErrorCode> {
    validate_worker(message)?;
    encode(message)
}

fn encode<M: Serialize>(message: &M) -> Result<Vec<u8>, ErrorCode> {
    let mut bytes = serde_json::to_vec(&Line {
        v: Version,
        message,
    })
    .map_err(|_| ErrorCode::InvalidRequest)?;
    bytes.push(b'\n');
    line_body(&bytes, true)?;
    Ok(bytes)
}
