//! Offline scripts for exercising the worker protocol with real processes.

use serde_json::json;
use std::ffi::OsString;
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;
use vocs_engine_protocol::MAX_LINE_BYTES;
use vocs_engine_protocol::worker::{
    Adapter, EngineDecoder, EngineMessage, Finish, Versions, WorkerMessage, encode_worker,
};

/// Select a script with one argument: `normal`, `graceful`, `ignore-stop`, `late`,
/// `abrupt`, `garbage`, `oversized`, `descendant`, `env`, `no-ready`, or `blocked-input`.
/// `program` is the path to the same fixture binary, for the descendant script.
pub fn run(program: &Path, script: &str) -> io::Result<()> {
    let invalid = |why| io::Error::new(io::ErrorKind::InvalidData, why);
    let wait = || thread::sleep(Duration::from_secs(15));
    if script == "descendant-child" {
        wait();
        return Ok(());
    }
    if !matches!(
        script,
        "normal"
            | "graceful"
            | "ignore-stop"
            | "late"
            | "abrupt"
            | "garbage"
            | "oversized"
            | "descendant"
            | "env"
            | "no-ready"
            | "blocked-input"
    ) {
        return Err(invalid("unknown fixture script"));
    }
    // Start before reading even the first command; the runner must already own the tree.
    #[allow(clippy::zombie_processes)] // The descendant deliberately outlives this fixture.
    let descendant = if script == "descendant" {
        Some(
            Command::new(program)
                .arg("descendant-child")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()?,
        )
    } else {
        None
    };
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut decoder = EngineDecoder::default();
    let mut line = Vec::new();
    let mut active = None;
    while input.read_until(b'\n', &mut line)? != 0 {
        let command = decoder
            .decode(&line)
            .map_err(|_| invalid("invalid engine command"))?;
        line.clear();
        let mut emit = |message| {
            decoder
                .observe(&message)
                .map_err(|_| invalid("invalid fixture message order"))?;
            output.write_all(
                &encode_worker(&message).map_err(|_| invalid("invalid fixture message"))?,
            )?;
            output.flush()
        };
        match command {
            EngineMessage::Start(_) => {
                if script == "no-ready" {
                    wait();
                    return Ok(());
                }
                if script == "normal" {
                    let mut stderr = io::stderr().lock();
                    stderr.write_all(&[b'x'; 8192])?;
                    stderr.write_all(b"diagnostic-tail")?;
                }
                emit(WorkerMessage::Ready {
                    adapter: Adapter {
                        id: "pi".into(),
                        runtime: "sdk".into(),
                    },
                    versions: Versions {
                        worker: "fixture".into(),
                        node: "none".into(),
                        harness: None,
                    },
                })?;
                if script == "blocked-input" {
                    wait();
                    return Ok(());
                }
            }
            EngineMessage::Turn { attempt_id, .. } => {
                emit(WorkerMessage::Event {
                    event: object(json!({"phase": "running"})),
                })?;
                active = Some(attempt_id);
                match script {
                    "normal" => emit(WorkerMessage::ApprovalRequested {
                        handle: "fixture-approval".into(),
                        request: object(json!({"kind": "file_change"})),
                    })?,
                    "abrupt" => std::process::exit(23),
                    "garbage" => {
                        output.write_all(b"not-json\n")?;
                        return output.flush();
                    }
                    "oversized" => {
                        output.write_all(&vec![b'x'; MAX_LINE_BYTES + 1])?;
                        return output.flush();
                    }
                    "descendant" => emit(WorkerMessage::Event {
                        event: object(
                            json!({"descendant_pid": descendant.as_ref().expect("descendant exists").id()}),
                        ),
                    })?,
                    "env" => {
                        let mut names: Vec<OsString> =
                            std::env::vars_os().map(|(name, _)| name).collect();
                        names.sort();
                        let names: Vec<_> =
                            names.iter().map(|name| name.to_string_lossy()).collect();
                        emit(WorkerMessage::Event {
                            event: object(
                                json!({"names": names, "sample": std::env::var("VOCS_FIXTURE_SAMPLE").ok()}),
                            ),
                        })?;
                        emit(finished(active.take(), Finish::Completed)?)?;
                    }
                    _ => {}
                }
            }
            EngineMessage::ApprovalDecision { handle, outcome }
                if script == "normal" && handle == "fixture-approval" =>
            {
                emit(WorkerMessage::Event {
                    event: object(json!({"decision": outcome})),
                })?;
                emit(finished(active.take(), Finish::Completed)?)?;
            }
            EngineMessage::ApprovalDecision { .. } => {
                return Err(invalid("unexpected approval decision"));
            }
            EngineMessage::Stop {} => {
                if script == "ignore-stop" {
                    continue;
                }
                if let Some(attempt) = active.take() {
                    let outcome = if script == "late" {
                        thread::sleep(Duration::from_millis(75));
                        Finish::Completed
                    } else {
                        Finish::Cancelled
                    };
                    emit(finished(Some(attempt), outcome)?)?;
                }
                return Ok(());
            }
        }
    }
    if script == "ignore-stop" {
        wait();
    }
    Ok(())
}

fn object(value: serde_json::Value) -> vocs_engine_protocol::Object {
    match value {
        serde_json::Value::Object(map) => map,
        _ => unreachable!("fixture uses object literals"),
    }
}

fn finished(attempt: Option<String>, outcome: Finish) -> io::Result<WorkerMessage> {
    Ok(WorkerMessage::TurnFinished {
        attempt_id: attempt.ok_or_else(|| io::Error::other("no active fixture turn"))?,
        outcome,
        reason: None,
    })
}
