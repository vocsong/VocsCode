use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde_json::{json, value::to_raw_value};
use vocs_engine_core::{Access, SessionId};
use vocs_engine_protocol::{
    Decision, Operation, Reply, ReplyBody, Request, RequestBody, SessionKind, TurnInput, Version,
};
use vocs_engine_store::{Scope, Store};
use vocs_engine_transport::{ClientTransport, EventPoller, FileMailbox, Frame};

use crate::{
    Failure, Result, config,
    local::{self, Grant, RunMarker},
    options::Flags,
    print, serve,
};

pub fn run(args: Vec<String>) -> Result<u8> {
    let mut args = args.into_iter();
    let command = args
        .next()
        .ok_or_else(|| Failure::usage("expected a command; see engine/README.md"))?;
    let action = if matches!(
        command.as_str(),
        "grant" | "session" | "turn" | "control" | "approval" | "operation"
    ) {
        args.next()
            .ok_or_else(|| Failure::usage("expected a subcommand"))?
    } else {
        String::new()
    };
    let mut flags = Flags::parse(args)?;
    let state = flags.path("state")?;
    match (command.as_str(), action.as_str()) {
        ("init", "") => init(&state, flags),
        ("grant", "create") => administer(&state, flags, true),
        ("grant", "revoke") => administer(&state, flags, false),
        ("chat", "") => {
            let config = flags.path("config")?;
            let grant = flags.path("grant-file")?;
            let workspace = flags.required("workspace")?;
            let session = flags.optional("session-id")?;
            flags.finish()?;
            serve::chat::run(&state, &config, &grant, &workspace, session.as_deref())?;
            Ok(0)
        }
        ("serve", "") => {
            let config = flags.path("config")?;
            flags.finish()?;
            serve::run(&state, &config)?;
            Ok(0)
        }
        ("stop", "") => {
            flags.finish()?;
            let (root, mailbox) = local::mailbox(&state, false)?;
            RunMarker::ask_to_stop(&root, &mailbox)?;
            print(&json!({"outcome":"stop_requested"}))?;
            Ok(0)
        }
        _ => client(&state, &command, &action, flags),
    }
}

fn init(state: &Path, mut flags: Flags) -> Result<u8> {
    let workspace_paths = flags.many("workspace");
    flags.finish()?;
    let (root, mailbox) = local::mailbox(state, true)?;
    let _exclusive = mailbox.engine().map_err(Failure::transport)?;
    let database = root.join(local::DATABASE);
    match std::fs::symlink_metadata(&database) {
        Ok(_) => return Err(Failure::usage("state is already initialized")),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        Err(_) => return Err(Failure::unavailable("could not check state store")),
    }
    let workspaces = workspace_paths
        .iter()
        .map(|path| workspace(path))
        .collect::<Result<std::collections::BTreeSet<_>>>()?;
    let grant = Grant::issue("owner")?;
    let mut store =
        Store::open(database, Default::default(), &mut local::now_ms).map_err(Failure::store)?;
    let full = Access {
        view: true,
        control: true,
        approve: true,
    };
    store
        .add_grant(grant.auth(), Scope::BotCreate, full, &mut local::now_ms)
        .map_err(Failure::store)?;
    for path in &workspaces {
        store
            .add_grant(
                grant.auth(),
                Scope::WorkspaceCreate(path),
                full,
                &mut local::now_ms,
            )
            .map_err(Failure::store)?;
    }
    print(&grant.json())?;
    Ok(0)
}

fn workspace(path: &str) -> Result<String> {
    local::workspace(path).ok_or_else(|| {
        let existing = Path::new(path).is_absolute() && Path::new(path).is_dir();
        match local::desktop_profile_conflict(Path::new(path)).filter(|_| existing) {
            Some(conflict) => Failure::usage(conflict.message("workspace")),
            None => Failure::usage("workspace must identify an existing absolute directory"),
        }
    })
}

fn administer(state: &Path, mut flags: Flags, create: bool) -> Result<u8> {
    let session = flags.optional("session-id")?.map(SessionId::from);
    let workspace_path = flags.optional("workspace")?;
    let bot = flags.flag("bot")?;
    let access = if create {
        Some(Access {
            view: flags.flag("view")?,
            control: flags.flag("control")?,
            approve: flags.flag("approve")?,
        })
    } else {
        None
    };
    let identity = if create {
        flags.required("client-id")?
    } else {
        flags.required("grant-file")?
    };
    flags.finish()?;
    let (root, mailbox) = local::mailbox(state, false)?;
    let _exclusive = mailbox.engine().map_err(Failure::transport)?;
    let canonical;
    let scope = match (session.as_ref(), workspace_path.as_deref(), bot) {
        (Some(id), None, false) => Scope::Session(id),
        (None, Some(path), false) => {
            canonical = workspace(path)?;
            Scope::WorkspaceCreate(&canonical)
        }
        (None, None, true) => Scope::BotCreate,
        _ => {
            return Err(Failure::usage(
                "specify exactly one of --session-id, --workspace or --bot",
            ));
        }
    };
    let mut store = local::store(&root)?;
    if let Some(access) = access {
        let grant = Grant::issue(&identity)?;
        store
            .add_grant(grant.auth(), scope, access, &mut local::now_ms)
            .map_err(Failure::store)?;
        print(&grant.json())?;
    } else {
        let grant = Grant::read(&PathBuf::from(identity))?;
        let revoked = store
            .revoke_grant(grant.auth(), scope, &mut local::now_ms)
            .map_err(Failure::store)?;
        if revoked == 0 {
            return Err(Failure::protocol(vocs_engine_protocol::ErrorCode::NotFound));
        }
        print(&json!({"outcome":"revoked","revoked":revoked}))?;
    }
    Ok(0)
}

fn client(state: &Path, command: &str, action: &str, mut flags: Flags) -> Result<u8> {
    let path = flags.path("grant-file")?;
    let doctor = (command, action) == ("doctor", "");
    let started = Instant::now();
    let started_ms = local::now_ms();
    let timeout = flags.number_or(
        "timeout-ms",
        if doctor {
            crate::readiness::CLIENT_WAIT_MS
        } else {
            5000
        },
    )?;
    if !(1..=60_000).contains(&timeout) {
        return Err(Failure::usage("--timeout-ms must be between 1 and 60000"));
    }
    let timeout = Duration::from_millis(timeout);
    let follow = if (command, action) == ("session", "events") {
        flags.flag("follow")?
    } else {
        false
    };
    let operation = operation(command, action, &mut flags)?;
    let intent_id = if operation.mutates() {
        Some(flags.required("intent-id")?)
    } else {
        None
    };
    flags.finish()?;
    let grant = Grant::read(&path)?;
    let (_, mailbox) = local::mailbox(state, false)?;
    if follow
        && let Operation::SessionEvents {
            session_id,
            after_seq,
        } = operation
    {
        return follow_events(mailbox, grant.auth().token, &session_id, after_seq, timeout);
    }
    let mut request = Request {
        v: Version,
        request_id: local::random()?,
        body: RequestBody {
            intent_id,
            operation,
        },
    };
    let remaining = || {
        timeout
            .checked_sub(started.elapsed())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| {
                Failure::unavailable("readiness check did not complete before the client deadline")
            })
    };
    loop {
        let frame = Frame {
            grant: grant.auth().token.to_owned(),
            request: to_raw_value(&request).map_err(|_| Failure::usage("invalid request"))?,
        };
        let wait = if doctor { remaining()? } else { timeout };
        let reply = mailbox
            .send(&frame, Some(&request.request_id), wait)
            .map_err(Failure::transport)?;
        if !doctor || !awaiting_completion(&reply.result, started_ms) {
            return show_reply(&reply);
        }
        std::thread::sleep(remaining()?.min(Duration::from_millis(200)));
        request.request_id = local::random()?;
    }
}

/// Whether to ask a doctor again: the reply has route checks but no probe completion from the
/// command's start onwards. No route checks means there is nothing to wait for, and errors are
/// final. Wall-clock milliseconds are coarse, so a completion in the very millisecond the command
/// started is current: a fast engine can admit the request and finish a failing probe within it.
fn awaiting_completion(reply: &ReplyBody, started_ms: u64) -> bool {
    matches!(reply, ReplyBody::Doctor { checks, readiness, .. }
        if checks.len() > 5 && readiness.checked_ms.is_none_or(|ms| ms < started_ms))
}

fn show_reply(reply: &Reply) -> Result<u8> {
    print(&serde_json::to_value(reply).map_err(|_| Failure::unavailable("unrenderable reply"))?)?;
    Ok(u8::from(matches!(reply.result, ReplyBody::Error { .. })))
}

fn operation(command: &str, action: &str, f: &mut Flags) -> Result<Operation> {
    use Operation::*;
    let op = match (command, action) {
        ("info", "") => EngineInfo {},
        ("doctor", "") => RunnerDoctor {
            target: f.default("target", config::TARGET)?,
            harness: f.default("harness", config::HARNESS)?,
            auth_route: f.default("auth-route", config::AUTH_ROUTE)?,
        },
        ("session", "create") => SessionCreate {
            kind: match f.required("kind")?.as_str() {
                "bot" => SessionKind::Bot,
                "job" => SessionKind::Job,
                _ => return Err(Failure::usage("--kind must be bot or job")),
            },
            workspace: f.optional("workspace")?,
            predecessor: f.optional("predecessor")?,
            target: f.default("target", config::TARGET)?,
            harness: f.default("harness", config::HARNESS)?,
            auth_route: f.default("auth-route", config::AUTH_ROUTE)?,
        },
        ("session", "get") => SessionGet {
            session_id: f.required("session-id")?,
        },
        ("session", "events") => SessionEvents {
            session_id: f.required("session-id")?,
            after_seq: f.number_or("after-seq", 0)?,
        },
        ("session", "stop") => SessionStop {
            session_id: f.required("session-id")?,
            controller_generation: f.number("generation")?,
            attempt_id: f.required("attempt-id")?,
        },
        ("session", "stop-worker") => SessionStopWorker {
            session_id: f.required("session-id")?,
            controller_generation: f.number("generation")?,
            writer: f.number("writer")?,
        },
        ("session", "reconcile") => SessionReconcile {
            session_id: f.required("session-id")?,
            controller_generation: f.number("generation")?,
            reason: f.required("reason")?,
            writer_stopped: f.flag("writer-stopped")?,
        },
        ("control", "acquire") => ControllerAcquire {
            session_id: f.required("session-id")?,
            controller_generation: f.number("generation")?,
            expected_revision: f.number("revision")?,
        },
        ("control", "transfer") => ControllerTransfer {
            session_id: f.required("session-id")?,
            controller_generation: f.number("generation")?,
            expected_revision: f.number("revision")?,
            client_id: f.required("client-id")?,
        },
        ("control", "release") => ControllerRelease {
            session_id: f.required("session-id")?,
            controller_generation: f.number("generation")?,
            expected_revision: f.number("revision")?,
        },
        ("turn", "submit") => TurnSubmit {
            session_id: f.required("session-id")?,
            controller_generation: f.number("generation")?,
            expected_revision: f.number("revision")?,
            input: TurnInput {
                text: f.required("text")?,
            },
        },
        ("approval", "decide") => ApprovalDecide {
            session_id: f.required("session-id")?,
            approval_id: f.required("approval-id")?,
            attempt_id: f.required("attempt-id")?,
            decision: match f.required("decision")?.as_str() {
                "allow_once" => Decision::AllowOnce,
                "deny" => Decision::Deny,
                _ => return Err(Failure::usage("--decision must be allow_once or deny")),
            },
        },
        ("operation", "get") => OperationGet {
            operation_id: f.required("operation-id")?,
        },
        _ => return Err(Failure::usage("unknown command; see engine/README.md")),
    };
    Ok(op)
}

fn follow_events(
    mailbox: FileMailbox,
    token: &str,
    session: &str,
    after: u64,
    timeout: Duration,
) -> Result<u8> {
    // EventPoller owns cursor validation. Preserve the full error envelope for the CLI.
    struct Replies(FileMailbox, Mutex<Option<Reply>>);
    impl ClientTransport for Replies {
        fn send(
            &self,
            frame: &Frame,
            id: Option<&str>,
            timeout: Duration,
        ) -> std::result::Result<Reply, vocs_engine_transport::Error> {
            let reply = self.0.send(frame, id, timeout)?;
            if matches!(reply.result, ReplyBody::Error { .. }) {
                *self.1.lock().unwrap() = Some(reply.clone());
            }
            Ok(reply)
        }
    }
    let client = Replies(mailbox, Mutex::new(None));
    let mut poller = EventPoller::new(after, Duration::from_millis(50));
    loop {
        match poller.poll(&client, token, session, local::random()?, timeout) {
            Ok(events) => {
                for event in events {
                    print(
                        &serde_json::to_value(event)
                            .map_err(|_| Failure::unavailable("unrenderable event"))?,
                    )?;
                }
            }
            Err(vocs_engine_transport::Error::Rejected(_)) => {
                let reply = client
                    .1
                    .lock()
                    .unwrap()
                    .take()
                    .ok_or_else(|| Failure::unavailable("missing event error reply"))?;
                return show_reply(&reply);
            }
            Err(vocs_engine_transport::Error::CursorGap) => {
                return Err(Failure::unavailable(
                    "event gap; read a fresh Session snapshot before resuming",
                ));
            }
            Err(error) => return Err(Failure::transport(error)),
        }
    }
}

#[cfg(test)]
mod tests {
    use vocs_engine_protocol::{
        CheckName, DoctorCheck, DoctorReadiness, Readiness, ReadinessState, ReplyBody,
    };

    use super::awaiting_completion;

    fn doctor(routes: usize, checked_ms: Option<u64>) -> ReplyBody {
        let names = [
            CheckName::StateDirectory,
            CheckName::Store,
            CheckName::WorkerProgram,
            CheckName::Containment,
            CheckName::Harness,
            CheckName::ClaudeCode,
            CheckName::Antigravity,
        ];
        ReplyBody::Doctor {
            target: "local".into(),
            harness: "pi".into(),
            checks: names[..5 + routes]
                .iter()
                .map(|&name| DoctorCheck {
                    name,
                    status: Readiness::Unknown,
                    detail: None,
                    auth: None,
                    version: None,
                })
                .collect(),
            readiness: DoctorReadiness {
                state: ReadinessState::Fresh,
                checked_ms,
            },
        }
    }

    #[test]
    fn a_doctor_waits_only_for_a_completion_from_before_the_command() {
        let started = 1_000;
        assert!(
            awaiting_completion(&doctor(2, None), started),
            "no completion yet"
        );
        assert!(
            awaiting_completion(&doctor(2, Some(started - 1)), started),
            "older completion"
        );
        assert!(
            !awaiting_completion(&doctor(2, Some(started)), started),
            "a completion in the command's own millisecond is current"
        );
        assert!(!awaiting_completion(&doctor(2, Some(started + 1)), started));
        assert!(
            !awaiting_completion(&doctor(0, None), started),
            "no routes, nothing to wait for"
        );
        let error = ReplyBody::Error {
            code: vocs_engine_protocol::ErrorCode::NotAuthorized,
            message: "no".into(),
        };
        assert!(!awaiting_completion(&error, started), "errors are final");
    }
}
