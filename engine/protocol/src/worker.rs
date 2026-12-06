//! Worker messages are framed as one bounded UTF-8 JSON object followed by LF.
use crate::{
    Decision, ErrorCode, MAX_LINE_BYTES, Object, SessionKind, TurnInput, VERSION, Version,
};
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
    Turn { input: TurnInput },
    #[serde(rename = "approval.decision")]
    ApprovalDecision { handle: String, outcome: Decision },
    #[serde(rename = "stop")]
    Stop {},
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Start {
    pub attempt_id: String,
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
    ApprovalRequested { handle: String, request: Object },
    #[serde(rename = "native_ref")]
    NativeRef {
        #[serde(rename = "ref")]
        reference: Object,
    },
    #[serde(rename = "turn.finished")]
    TurnFinished {
        outcome: Finish,
        #[serde(deserialize_with = "nullable")]
        reason: Option<String>,
    },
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
            Self::Turn { input } => !input.text.is_empty(),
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
    let body = line.strip_suffix(b"\n").ok_or(ErrorCode::InvalidRequest)?;
    if body.contains(&b'\n') || line.len() > MAX_LINE_BYTES {
        return Err(ErrorCode::InvalidRequest);
    }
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
    decode(line)
}

/// Read side guard for the required initial start and prohibition on a second start.
#[derive(Debug, Default)]
pub struct EngineDecoder {
    started: bool,
}
impl EngineDecoder {
    pub fn decode(&mut self, line: &[u8]) -> Result<EngineMessage, ErrorCode> {
        let msg = decode_engine(line)?;
        let start = matches!(msg, EngineMessage::Start(_));
        if self.started == start {
            return Err(ErrorCode::InvalidRequest);
        }
        self.started = true;
        Ok(msg)
    }
}

pub fn encode<M: Serialize>(message: &M) -> Result<Vec<u8>, ErrorCode> {
    let mut bytes = serde_json::to_vec(&Line {
        v: Version,
        message,
    })
    .map_err(|_| ErrorCode::InvalidRequest)?;
    if bytes.len() >= MAX_LINE_BYTES {
        return Err(ErrorCode::InvalidRequest);
    }
    bytes.push(b'\n');
    Ok(bytes)
}
