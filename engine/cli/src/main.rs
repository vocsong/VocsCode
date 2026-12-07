#[cfg(any(windows, target_os = "linux"))]
mod app;
#[cfg(any(windows, target_os = "linux"))]
mod bridge;
#[cfg(any(windows, target_os = "linux"))]
mod config;
#[cfg(any(windows, target_os = "linux"))]
mod local;
#[cfg(any(windows, target_os = "linux"))]
mod options;
#[cfg(any(windows, target_os = "linux"))]
mod readiness;
#[cfg(any(windows, target_os = "linux"))]
mod serve;
#[cfg(any(windows, target_os = "linux"))]
mod supervise;

use std::io::{self, Write};
use std::process::ExitCode;

use serde_json::{Value, json};

const VERSION: &str = env!("CARGO_PKG_VERSION");
type Result<T> = std::result::Result<T, Failure>;

struct Failure {
    code: u8,
    message: String,
    protocol: Option<vocs_engine_protocol::ErrorCode>,
}

impl Failure {
    #[cfg(any(windows, target_os = "linux"))]
    fn usage(message: impl Into<String>) -> Self {
        Self {
            code: 2,
            message: message.into(),
            protocol: None,
        }
    }

    fn unavailable(message: impl Into<String>) -> Self {
        Self {
            code: 3,
            message: message.into(),
            protocol: None,
        }
    }

    #[cfg(any(windows, target_os = "linux"))]
    fn store(error: vocs_engine_store::Error) -> Self {
        use vocs_engine_store::Error;
        match error {
            Error::Core(code) => Self::protocol(code.into()),
            Error::InUse => Self::unavailable("engine is running (store in use)"),
            _ => Self::unavailable(format!("store: {error}")),
        }
    }

    #[cfg(any(windows, target_os = "linux"))]
    fn protocol(code: vocs_engine_protocol::ErrorCode) -> Self {
        let vocs_engine_protocol::ReplyBody::Error { message, .. } = bridge::error(code) else {
            unreachable!("protocol error has a message")
        };
        Self {
            code: 1,
            message,
            protocol: Some(code),
        }
    }

    #[cfg(any(windows, target_os = "linux"))]
    fn transport(error: vocs_engine_transport::Error) -> Self {
        use vocs_engine_transport::Error;
        match error {
            Error::EngineAlreadyRunning => Self::unavailable("engine is running"),
            Error::TimedOut => {
                Self::unavailable("engine request timed out; admission may have occurred")
            }
            _ => Self::unavailable(format!("mailbox: {error}")),
        }
    }
}

fn print(value: &Value) -> Result<()> {
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, value)
        .map_err(|_| Failure::unavailable("could not write JSON output"))?;
    out.write_all(b"\n")
        .and_then(|()| out.flush())
        .map_err(|_| Failure::unavailable("could not write JSON output"))
}

fn run() -> Result<u8> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args == ["--version"] {
        print(&json!({"engine_version": VERSION}))?;
        return Ok(0);
    }
    #[cfg(any(windows, target_os = "linux"))]
    return app::run(
        args.into_iter()
            .map(|arg| {
                arg.into_string()
                    .map_err(|_| Failure::usage("arguments must be UTF-8"))
            })
            .collect::<Result<Vec<_>>>()?,
    );
    #[cfg(not(any(windows, target_os = "linux")))]
    Err(Failure::unavailable(
        "local engine transport is unavailable on this target",
    ))
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => code.into(),
        Err(error) => {
            eprintln!("vocs-engine: {}", error.message);
            let result = match error.protocol {
                Some(code) => json!({"outcome":"error","code":code,"message":error.message}),
                None => json!({"outcome":"error","exit_code":error.code}),
            };
            let _ = print(&result);
            error.code.into()
        }
    }
}
