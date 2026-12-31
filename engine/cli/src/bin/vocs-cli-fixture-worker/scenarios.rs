//! Script only the extra wire cases the shared runner fixture doesn't cover.
use std::io::{self, BufRead, Write};
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::json;
use vocs_engine_protocol::worker::{
    Adapter, EngineDecoder, EngineMessage, FatalCode, Finish, Versions, WorkerMessage,
    encode_worker,
};
use vocs_engine_protocol::{MAX_LINE_BYTES, Object};

pub fn selected(script: &str) -> bool {
    matches!(
        script,
        "native-ref"
            | "fatal-before-ready"
            | "eof-before-ready"
            | "wrong-version"
            | "invalid-bot-approval"
            | "wrong-attempt"
            | "pending-eof"
    )
}

pub fn run(script: &str) -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut decoder = EngineDecoder::default();
    let Some(EngineMessage::Start(start)) = read(&mut input, &mut decoder)? else {
        return Err(io::Error::other("fixture expected start"));
    };
    if script == "eof-before-ready" {
        return Ok(());
    }
    if script == "fatal-before-ready" {
        return emit(
            &mut output,
            &WorkerMessage::Fatal {
                code: FatalCode::AdapterStartFailed,
                message: "offline fixture startup failure".into(),
            },
        );
    }
    let ready = WorkerMessage::Ready {
        adapter: Adapter {
            id: "pi".into(),
            runtime: "sdk".into(),
        },
        versions: Versions {
            worker: "fixture".into(),
            node: "none".into(),
            harness: None,
        },
    };
    decoder.observe(&ready).unwrap();
    emit(&mut output, &ready)?;
    let state = Path::new(&start.paths.state);
    if script == "native-ref" {
        let file = state.join(format!("start-ref-{}.json", std::process::id()));
        std::fs::write(file, serde_json::to_vec(&start.native_ref)?)?;
        emit(
            &mut output,
            &WorkerMessage::NativeRef {
                reference: object(json!({"fixture":"resumable"})),
            },
        )?;
    }
    let mut active = None;
    while let Some(message) = read(&mut input, &mut decoder)? {
        match message {
            EngineMessage::Turn { attempt_id, .. } => match script {
                "native-ref" => {
                    let finished = finish(attempt_id, Finish::Completed);
                    decoder.observe(&finished).unwrap();
                    emit(&mut output, &finished)?;
                }
                "pending-eof" | "invalid-bot-approval" => {
                    active = Some(attempt_id);
                    emit(
                        &mut output,
                        &WorkerMessage::ApprovalRequested {
                            handle: "fixture-private-handle".into(),
                            request: object(json!({"title":"fixture approval"})),
                        },
                    )?;
                    if script == "pending-eof" {
                        let deadline = Instant::now() + vocs_engine_runner::fixture::HANG;
                        while !state.join("abandon-channel").is_file() {
                            if Instant::now() >= deadline {
                                return Err(io::Error::other(
                                    "fixture timed out waiting to close its channel",
                                ));
                            }
                            std::thread::sleep(Duration::from_millis(10));
                        }
                        return Ok(());
                    }
                }
                "wrong-version" => {
                    output.write_all(b"{\"v\":2,\"type\":\"event\",\"event\":{}}\n")?;
                    return output.flush();
                }
                "wrong-attempt" => {
                    active = Some(attempt_id);
                    emit(
                        &mut output,
                        &finish("not-the-active-attempt".into(), Finish::Completed),
                    )?;
                }
                _ => unreachable!(),
            },
            EngineMessage::Stop {} => {
                if let Some(id) = active.take() {
                    emit(&mut output, &finish(id, Finish::Cancelled))?;
                }
            }
            _ => return Err(io::Error::other("unexpected fixture command")),
        }
    }
    Ok(())
}

fn read(
    input: &mut impl BufRead,
    decoder: &mut EngineDecoder,
) -> io::Result<Option<EngineMessage>> {
    let mut line = Vec::new();
    let n = std::io::Read::take(input, (MAX_LINE_BYTES + 1) as u64).read_until(b'\n', &mut line)?;
    if n == 0 {
        return Ok(None);
    }
    decoder
        .decode(&line)
        .map(Some)
        .map_err(|error| io::Error::other(format!("fixture request: {error:?}")))
}

fn emit(output: &mut impl Write, message: &WorkerMessage) -> io::Result<()> {
    let line = encode_worker(message)
        .map_err(|error| io::Error::other(format!("fixture response: {error:?}")))?;
    output.write_all(&line)?;
    output.flush()
}

fn object(value: serde_json::Value) -> Object {
    let serde_json::Value::Object(object) = value else {
        unreachable!("fixture literals are objects")
    };
    object
}

fn finish(attempt_id: String, outcome: Finish) -> WorkerMessage {
    WorkerMessage::TurnFinished {
        attempt_id,
        outcome,
        reason: None,
    }
}
