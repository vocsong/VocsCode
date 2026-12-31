//! Offline scripts for exercising the worker protocol with real processes.

use serde::Deserialize;
use serde_json::json;
use std::ffi::OsString;
use std::io::{self, BufRead, Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;
use vocs_engine_protocol::worker::{
    Adapter, EngineDecoder, EngineMessage, FatalCode, Finish, RouteAuth, RouteName, RouteProbe,
    RouteReadiness, Versions, WorkerMessage, decode_engine, encode_worker,
};
use vocs_engine_protocol::{Decision, ErrorCode, MAX_LINE_BYTES, Object, Readiness};

/// How long a hanging fixture lives if nobody ends it. Tests end it themselves; this only keeps a
/// broken run from leaving processes behind, so it must stay far above every limit a test uses.
pub const HANG: Duration = Duration::from_secs(600);

/// Wait for a test to create the file named by `VOCS_FIXTURE_STREAM_GATE`.
fn wait_for_gate() -> io::Result<()> {
    let gate = std::env::var_os("VOCS_FIXTURE_STREAM_GATE")
        .ok_or_else(|| io::Error::other("missing stream gate"))?;
    let started = std::time::Instant::now();
    while !Path::new(&gate).is_file() {
        if started.elapsed() >= HANG {
            return Err(io::Error::other("fixture stream gate timed out"));
        }
        thread::sleep(Duration::from_millis(10));
    }
    Ok(())
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Script {
    #[serde(default)]
    startup: Vec<WorkerMessage>,
    turns: Vec<ScriptTurn>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ScriptTurn {
    events: Vec<Object>,
    decision: Option<Decision>,
}

/// Select a script with one argument: `normal`, `graceful`, `ignore-stop`, `late`,
/// `abrupt`, `garbage`, `oversized`, `descendant`, `env`, `no-ready`, `gated-ready`, or `blocked-input`.
/// A JSON script can also supply `startup` messages before `ready`.
/// `program` is the path to the same fixture binary, for the descendant script.
pub fn run(program: &Path, script: &str) -> io::Result<()> {
    let invalid = |why| io::Error::new(io::ErrorKind::InvalidData, why);
    let wait = || thread::sleep(HANG);
    if script == "descendant-child" {
        // A CLI integration fixture uses this descendant as the hanging provider executable.
        let _live = std::env::var_os("VOCS_FIXTURE_CLI_LOCK")
            .map(|path| {
                let path = std::path::PathBuf::from(path);
                let file = std::fs::File::create_new(&path)?;
                file.lock()?;
                std::fs::write(path.with_extension("ready"), b"ready")?;
                Ok::<_, io::Error>(file)
            })
            .transpose()?;
        wait();
        return Ok(());
    }
    let custom = script.starts_with('{');
    let plan: Script = if custom {
        serde_json::from_str(script).map_err(io::Error::other)?
    } else {
        Script::default()
    };
    let mut startup = plan.startup;
    let mut turns = plan.turns.into_iter();
    let mut expected_decision = None;
    let script = if custom { "custom" } else { script };
    let burst = script
        .strip_prefix("burst:")
        .and_then(|count| count.parse::<usize>().ok());
    if burst.is_none()
        && !matches!(
            script,
            "normal"
                | "custom"
                | "eof-marker"
                | "graceful"
                | "ignore-stop"
                | "late"
                | "abrupt"
                | "garbage"
                | "oversized"
                | "descendant"
                | "env"
                | "no-ready"
                | "gated-ready"
                | "blocked-input"
                | "doctor"
                | "doctor-timeout"
                | "doctor-extra"
                | "doctor-wrong-type"
                | "doctor-swapped"
                | "doctor-nonzero"
                | "doctor-no-exit"
        )
    {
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
    let mut started = false;
    let mut pending_approval = None;
    while (&mut input)
        .take((MAX_LINE_BYTES + 1) as u64)
        .read_until(b'\n', &mut line)?
        != 0
    {
        if !started && matches!(decode_engine(&line), Ok(EngineMessage::Stop {})) {
            line.clear();
            continue;
        }
        let command = match decoder.decode(&line) {
            Ok(command) => command,
            Err(code) => return fatal(&mut output, code),
        };
        line.clear();
        if matches!(command, EngineMessage::Start(_)) {
            // Also allow deliberately out-of-order startup messages to test the receiver.
            for message in std::mem::take(&mut startup) {
                write_message(&mut output, &message)?;
            }
        }
        let mut emit = |message| {
            decoder
                .observe(&message)
                .map_err(|_| invalid("invalid fixture message order"))?;
            write_message(&mut output, &message)
        };
        match command {
            EngineMessage::Doctor { cwd, routes } => {
                return doctor(program, script, &cwd, routes, &mut output);
            }
            EngineMessage::Start(_) => {
                started = true;
                if script == "no-ready" {
                    wait();
                    return Ok(());
                }
                if script == "gated-ready" {
                    wait_for_gate()?;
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
                    event: object(json!({"type": "status", "status": "running"})),
                })?;
                active = Some(attempt_id);
                if let Some(count) = burst {
                    for index in 0..count {
                        emit(WorkerMessage::Event {
                            event: object(
                                json!({"type": "item.delta", "id": "fixture", "textDelta": index.to_string()}),
                            ),
                        })?;
                    }
                    emit(finished(active.take(), Finish::Completed)?)?;
                }
                match script {
                    "custom" | "normal" => {
                        let turn = if custom {
                            let Some(turn) = turns.next() else { return fatal(&mut output, ErrorCode::InvalidRequest); };
                            turn
                        } else { ScriptTurn { events: Vec::new(), decision: Some(Decision::AllowOnce) } };
                        for event in turn.events { emit(WorkerMessage::Event { event })?; }
                        if custom && turn.decision.is_none() {
                            emit(finished(active.take(), Finish::Completed)?)?;
                        } else {
                            expected_decision = if custom { turn.decision } else { None };
                            let handle = format!("fixture-approval-{}", active.as_deref().unwrap());
                            emit(WorkerMessage::ApprovalRequested {
                                handle: handle.clone(),
                                request: object(json!({"kind": "file_change", "title": "Write fixture notes"})),
                            })?;
                            pending_approval = Some(handle);
                        }
                    }
                    "doctor-timeout" => {
                        wait_for_gate()?;
                        for index in 0..8 {
                            emit(WorkerMessage::Event { event: log(format!("fixture overlap {index}")) })?;
                        }
                        emit(finished(active.take(), Finish::Completed)?)?;
                    }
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
                        event: log(json!({"descendant_pid": descendant.as_ref().expect("descendant exists").id()}).to_string()),
                    })?,
                    "env" => {
                        let mut names: Vec<OsString> =
                            std::env::vars_os().map(|(name, _)| name).collect();
                        names.sort();
                        let names: Vec<_> =
                            names.iter().map(|name| name.to_string_lossy()).collect();
                        emit(WorkerMessage::Event {
                            event: log(json!({
                                "names": names,
                                "sample": std::env::var("VOCS_FIXTURE_SAMPLE").ok(),
                                "temps": {
                                    "TMP": std::env::var("TMP").ok(),
                                    "TEMP": std::env::var("TEMP").ok(),
                                    "TMPDIR": std::env::var("TMPDIR").ok(),
                                },
                            }).to_string()),
                        })?;
                        emit(finished(active.take(), Finish::Completed)?)?;
                    }
                    _ => {}
                }
            }
            EngineMessage::ApprovalDecision { handle, outcome } => {
                if pending_approval.as_deref() != Some(&handle)
                    || expected_decision.is_some_and(|expected| expected != outcome)
                {
                    return fatal(&mut output, ErrorCode::InvalidRequest);
                }
                pending_approval = None;
                let message = match outcome {
                    Decision::AllowOnce => "allow_once",
                    Decision::Deny => "deny",
                };
                emit(WorkerMessage::Event {
                    event: log(message.into()),
                })?;
                emit(finished(active.take(), Finish::Completed)?)?;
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
                    pending_approval = None;
                    emit(finished(Some(attempt), outcome)?)?;
                    // This one scenario intentionally exits before its descendant.
                    if script == "descendant" {
                        return Ok(());
                    }
                }
            }
        }
    }
    if script == "ignore-stop" {
        wait();
    }
    if script == "eof-marker" {
        output.write_all(
            &encode_worker(&WorkerMessage::Event {
                event: log("fixture stdin closed".into()),
            })
            .map_err(|_| invalid("invalid EOF marker"))?,
        )?;
        output.flush()?;
    }
    Ok(())
}

fn doctor(
    program: &Path,
    script: &str,
    cwd: &str,
    routes: Vec<RouteProbe>,
    mut output: impl Write,
) -> io::Result<()> {
    if !script.starts_with("doctor") {
        return fatal(&mut output, ErrorCode::InvalidRequest);
    }
    if std::env::var("VOCS_FIXTURE_PROBE_STATE").is_ok_and(|value| value != cwd) {
        return Err(io::Error::other("wrong probe state environment"));
    }
    if script == "doctor-timeout" {
        // Intentional orphan on escalation. The test observes its actual PID, not just the leader.
        #[allow(clippy::zombie_processes)]
        let child = Command::new(program)
            .arg("descendant-child")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        // Publish atomically: the probe's deadline can end this process at any point.
        let staged = Path::new(cwd).join("descendant.tmp");
        std::fs::write(&staged, child.id().to_string())?;
        std::fs::rename(staged, Path::new(cwd).join("descendant.pid"))?;
        thread::sleep(HANG);
        return Ok(());
    }
    if script == "doctor-wrong-type" {
        return write_message(
            &mut output,
            &WorkerMessage::Event {
                event: Object::new(),
            },
        );
    }
    let mut routes = routes
        .into_iter()
        .map(|entry| {
            let (status, auth) = match entry.route {
                RouteName::ClaudeCode => (Readiness::RouteMismatch, Some(RouteAuth::ApiKey)),
                RouteName::Antigravity => (Readiness::SignInNeeded, None),
            };
            RouteReadiness {
                route: entry.route,
                status,
                auth,
                version: (entry.route == RouteName::ClaudeCode)
                    .then(|| "CLI build (preview)".into()),
                detail: Some(if entry.route == RouteName::ClaudeCode {
                    "Fixture CLI reports a different route.".into()
                } else {
                    format!(
                        "Profile {cwd}; fixture@example.invalid private-account {}",
                        std::env::var("VOCS_FIXTURE_SAMPLE").unwrap_or_default()
                    )
                }),
            }
        })
        .collect::<Vec<_>>();
    if script == "doctor-swapped" {
        routes.reverse();
    }
    let reply = WorkerMessage::DoctorResult { routes };
    write_message(&mut output, &reply)?;
    match script {
        "doctor-extra" => write_message(&mut output, &reply)?,
        "doctor-nonzero" => return Err(io::Error::other("fixture failed after replying")),
        "doctor-no-exit" => thread::sleep(HANG),
        _ => {}
    }
    Ok(())
}

fn write_message(output: &mut impl Write, message: &WorkerMessage) -> io::Result<()> {
    output.write_all(
        &encode_worker(message).map_err(|_| io::Error::other("invalid fixture message"))?,
    )?;
    output.flush()
}

fn fatal(output: &mut impl Write, error: ErrorCode) -> io::Result<()> {
    let code = if error == ErrorCode::UnsupportedProtocol {
        FatalCode::UnsupportedProtocol
    } else {
        FatalCode::InvalidMessage
    };
    let message = "invalid engine command";
    let line = encode_worker(&WorkerMessage::Fatal {
        code,
        message: message.into(),
    })
    .expect("fixed fatal line");
    output.write_all(&line)?;
    output.flush()?;
    Err(io::Error::new(io::ErrorKind::InvalidData, message))
}

fn log(message: String) -> Object {
    object(json!({"type": "log", "level": "info", "message": message}))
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
