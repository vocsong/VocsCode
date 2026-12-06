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
}

impl Failure {
    #[cfg(any(windows, target_os = "linux"))]
    fn usage(message: impl Into<String>) -> Self {
        Self {
            code: 2,
            message: message.into(),
        }
    }

    fn unavailable(message: impl Into<String>) -> Self {
        Self {
            code: 3,
            message: message.into(),
        }
    }

    #[cfg(any(windows, target_os = "linux"))]
    fn store(error: vocs_engine_store::Error) -> Self {
        if matches!(error, vocs_engine_store::Error::InUse) {
            Self::unavailable("engine is running (store in use)")
        } else {
            Self::unavailable(format!("store: {error}"))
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
            let _ = print(&json!({"outcome":"error","exit_code":error.code}));
            error.code.into()
        }
    }
}
