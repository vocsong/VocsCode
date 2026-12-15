//! Vocs Engine v1 JSON types and bounded codecs. No I/O.

mod client;
pub mod worker;
pub use client::*;

use serde::{Deserialize, Deserializer, Serialize, Serializer, de::DeserializeOwned};

pub const VERSION: u64 = 1;
pub const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;
pub type Object = serde_json::Map<String, serde_json::Value>;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Version;
impl Serialize for Version {
    fn serialize<S: Serializer>(&self, ser: S) -> Result<S::Ok, S::Error> {
        ser.serialize_u64(VERSION)
    }
}
impl<'de> Deserialize<'de> for Version {
    fn deserialize<D: Deserializer<'de>>(de: D) -> Result<Self, D::Error> {
        if u64::deserialize(de)? == VERSION {
            Ok(Self)
        } else {
            Err(serde::de::Error::custom("unsupported version"))
        }
    }
}

fn line_body(bytes: &[u8], require_lf: bool) -> Result<&[u8], ErrorCode> {
    if bytes.len() > MAX_LINE_BYTES {
        return Err(ErrorCode::InvalidRequest);
    }
    let body = match bytes.strip_suffix(b"\n") {
        Some(body) => body,
        None if !require_lf => bytes,
        None => return Err(ErrorCode::InvalidRequest),
    };
    if body.contains(&b'\n') {
        return Err(ErrorCode::InvalidRequest);
    }
    Ok(body)
}

fn checked_decode<T: DeserializeOwned>(bytes: &[u8]) -> Result<T, ErrorCode> {
    let bytes = line_body(bytes, false)?;
    #[derive(Deserialize)]
    struct Header {
        v: serde_json::Value,
    }
    let header: Header = serde_json::from_slice(bytes).map_err(|_| ErrorCode::InvalidRequest)?;
    if header.v.as_u64() != Some(VERSION) {
        return Err(ErrorCode::UnsupportedProtocol);
    }
    serde_json::from_slice(bytes).map_err(|_| ErrorCode::InvalidRequest)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    UnsupportedProtocol,
    NotAuthorized,
    StaleController,
    RevisionConflict,
    IntentPayloadConflict,
    RunnerUnavailable,
    SignInRequired,
    AuthRouteMismatch,
    AuthRouteUnknown,
    RecoveryRequired,
    InvalidState,
    InvalidApproval,
    StaleAttempt,
    NotFound,
    InvalidRequest,
    LimitExceeded,
    WorkspaceBusy,
}
impl From<vocs_engine_core::Error> for ErrorCode {
    fn from(error: vocs_engine_core::Error) -> Self {
        use vocs_engine_core::Error;
        match error {
            Error::UnsupportedProtocol => Self::UnsupportedProtocol,
            Error::NotAuthorized => Self::NotAuthorized,
            Error::StaleController => Self::StaleController,
            Error::RevisionConflict => Self::RevisionConflict,
            Error::IntentPayloadConflict => Self::IntentPayloadConflict,
            Error::RunnerUnavailable => Self::RunnerUnavailable,
            Error::SignInRequired => Self::SignInRequired,
            Error::AuthRouteMismatch => Self::AuthRouteMismatch,
            Error::AuthRouteUnknown => Self::AuthRouteUnknown,
            Error::RecoveryRequired => Self::RecoveryRequired,
            Error::InvalidState => Self::InvalidState,
            Error::InvalidApproval => Self::InvalidApproval,
            Error::StaleAttempt => Self::StaleAttempt,
            Error::NotFound => Self::NotFound,
            Error::InvalidRequest => Self::InvalidRequest,
            Error::LimitExceeded => Self::LimitExceeded,
            Error::WorkspaceBusy => Self::WorkspaceBusy,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionKind {
    Bot,
    Job,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    AllowOnce,
    Deny,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TurnInput {
    pub text: String,
}
