//! Local Vocs Engine client/engine transport. Do not put provider secrets in frames.

#[cfg(target_os = "linux")]
mod linux;
mod privacy;
#[cfg(windows)]
mod windows;
pub use privacy::{PrivacyError, PrivateDir};

#[cfg(any(windows, target_os = "linux"))]
mod mailbox;
#[cfg(any(windows, target_os = "linux"))]
pub use mailbox::{Clock, FileMailbox, MailboxEngine};

mod poll;
pub use poll::EventPoller;

#[cfg(all(test, any(windows, target_os = "linux")))]
mod tests;

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use std::fmt;
use std::time::Duration;
use vocs_engine_protocol::Reply;

/// Only the client grant belongs here; never send provider secrets.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Frame {
    pub grant: String,
    /// Original JSON value. The engine, not the transport, decodes it.
    pub request: Box<RawValue>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Privacy(PrivacyError),
    Io,
    EntropyUnavailable,
    TimedOut,
    QueueFull,
    EngineAlreadyRunning,
    RequestInFlight,
    NoRequestInFlight,
    FrameTooLarge,
    MalformedFrame,
    NonUtf8Frame,
    NonRegularFrame,
    InvalidFrameName,
    CleanupFailed,
    DirectoryFlushFailed,
    ReplyMismatch,
    UnexpectedReply,
    CursorGap,
    Rejected(vocs_engine_protocol::ErrorCode),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for Error {}

impl From<PrivacyError> for Error {
    fn from(error: PrivacyError) -> Self {
        Self::Privacy(error)
    }
}

/// Submit one request and wait for its own reply. Timing out does not cancel it.
pub trait ClientTransport: Send + Sync {
    /// Correlation is optional and supplied out of band. Transport rejections have no request ID.
    fn send(
        &self,
        frame: &Frame,
        expected_id: Option<&str>,
        timeout: Duration,
    ) -> Result<Reply, Error>;
}

/// An endpoint with an exclusive engine acquisition step.
pub trait Transport: ClientTransport {
    type Engine: EngineTransport;
    fn engine(&self) -> Result<Self::Engine, Error>;
}

/// An exclusive receiver with at most one request in flight. The engine owns grant
/// authorization and operation semantics; the transport does not dispatch requests.
pub trait EngineTransport {
    /// Never wait for a request or for a client to collect its reply.
    fn take(&mut self) -> Result<Option<Frame>, Error>;
    fn reply(&mut self, reply: &Reply) -> Result<(), Error>;
    /// Take a redacted operational notice, if one is pending.
    fn next_issue(&mut self) -> Option<Error>;
}
