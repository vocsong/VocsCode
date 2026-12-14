//! A direct terminal owns the exclusive engine lock. It never consumes mailbox frames.
use super::*;
use std::io::{self, BufRead, IsTerminal, Read, Write};
use wire::worker::{HarnessId, RouteName, Runtime};

fn terminal_error(_: io::Error) -> Failure {
    Failure::unavailable("terminal I/O failed")
}

fn line(input: &mut impl BufRead, limit: usize) -> Result<Option<String>> {
    let mut text = String::new();
    let n = input
        .take(limit as u64 + 2)
        .read_line(&mut text)
        .map_err(terminal_error)?;
    if n == 0 {
        return Ok(None);
    }
    if !text.ends_with('\n') {
        return Err(Failure::usage("incomplete or oversized input"));
    }
    text.pop();
    if text.ends_with('\r') {
        text.pop();
    }
    if text.len() > limit {
        return Err(Failure::usage("oversized input"));
    }
    Ok(Some(text))
}

fn confirm(
    input: &mut impl BufRead,
    out: &mut impl Write,
    scope: &str,
    challenge: &str,
) -> Result<Option<String>> {
    writeln!(out, "Enter text, then /send on its own line. /quit exits.")
        .map_err(terminal_error)?;
    out.flush().map_err(terminal_error)?;
    let mut text = String::new();
    let limit = core::Limits::default()
        .max_input_bytes
        .min(wire::MAX_LINE_BYTES / 8);
    while let Some(part) = line(input, limit.saturating_sub(text.len()))? {
        match part.as_str() {
            "/quit" => return Ok(None),
            "/send" => {
                text.pop();
                // JavaScript trimStart also skips the byte-order mark. Inspect a
                // prefix only; the text displayed and submitted must stay identical.
                let body = text.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
                if body.is_empty() {
                    return Ok(None);
                }
                if body.starts_with('/') {
                    return Err(Failure::usage("slash commands are unavailable in chat"));
                }
                // A pre-pasted yes or delimiter cannot authorize a later turn. Show escaped
                // content, including bidi controls, without executing terminal sequences.
                writeln!(
                    out,
                    "{scope}\nSend text: {text:?}\nType {challenge} to confirm this turn:"
                )
                .map_err(terminal_error)?;
                out.flush().map_err(terminal_error)?;
                return Ok((line(input, 64)?.as_deref() == Some(challenge)).then_some(text));
            }
            _ => {
                text.push_str(&part);
                text.push('\n');
            }
        }
    }
    Ok(None)
}

fn empty_workspace(path: &str) -> Result<()> {
    if local::workspace(path).as_deref() != Some(path)
        || !std::fs::read_dir(path).is_ok_and(|mut entries| entries.next().is_none())
    {
        return Err(Failure::usage(
            "chat requires an empty disposable workspace",
        ));
    }
    Ok(())
}

pub(crate) fn run(
    state: &Path,
    config_path: &Path,
    grant_path: &Path,
    workspace: &str,
    session: Option<&str>,
) -> Result<()> {
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err(Failure::usage("chat requires an interactive terminal"));
    }
    let (root, mailbox) = local::mailbox(state, false)?;
    let _exclusive = mailbox.engine().map_err(Failure::transport)?;
    let config = Config::read(config_path)?;
    let grant = Grant::read(grant_path)?;
    let workspace =
        local::workspace(workspace).ok_or_else(|| Failure::usage("invalid chat workspace"))?;
    let harness = &config.harness;
    let provider = match (harness.id, harness.runtime) {
        (HarnessId::ClaudeCode, Runtime::Sdk) => RouteName::ClaudeCode,
        // ACP sign-in and strict permission prompts are not proof of zero tools.
        // Refuse before opening the store, creating a Session or launching a worker.
        (HarnessId::Antigravity, Runtime::Cli) => {
            return Err(Failure::unavailable(
                "Antigravity ACP: disabling all tools is not verified",
            ));
        }
        _ => {
            return Err(Failure::usage(
                "expected a supported chat provider and runtime",
            ));
        }
    };
    if harness.model.provider != harness.id.name() {
        return Err(Failure::usage("chat model provider mismatch"));
    }
    let route = store::ChatRoute::new(provider, &harness.profile, &harness.model.model, &workspace)
        .map_err(Failure::store)?;
    let store = local::store(&root)?
        .into_chat(grant.auth(), route)
        .map_err(Failure::store)?;
    drop(
        PrivateDir::create(&root.join("workers"))
            .map_err(|_| Failure::unavailable("cannot prepare worker state root"))?,
    );
    let mut engine = Engine {
        root,
        config,
        store,
        workers: BTreeMap::new(),
        containment: wire::Readiness::Unknown,
        readiness: readiness::Cache::default(),
        store_unusable: None,
    };
    let result = engine.chat(
        &grant,
        &workspace,
        session,
        &mut io::stdin().lock(),
        &mut io::stdout().lock(),
    );
    engine.shutdown();
    result?;
    if engine.store_unusable.is_some() {
        return Err(Failure::unavailable("check writer state before continuing"));
    }
    Ok(())
}

fn fresh() -> Result<core::IntentId> {
    core::IntentId::new(local::random()?).map_err(|_| Failure::unavailable("cannot issue intent"))
}

fn check_confirmation(
    shown: &core::Snapshot,
    worker_changed: bool,
    refresh: impl FnOnce() -> Result<core::Snapshot>,
) -> Result<core::Snapshot> {
    if worker_changed {
        return Err(Failure::unavailable("worker state changed; turn not sent"));
    }
    let current = refresh()?;
    if shown != &current {
        return Err(Failure::unavailable("stale confirmation"));
    }
    Ok(current)
}

fn check_turn_deadline(deadline: Instant, store_unusable: bool) -> Result<()> {
    if store_unusable || Instant::now() >= deadline {
        return Err(Failure::unavailable(
            "turn unresolved; inspect Session before continuing",
        ));
    }
    Ok(())
}

impl Engine {
    fn chat(
        &mut self,
        grant: &Grant,
        workspace: &str,
        session: Option<&str>,
        input: &mut impl BufRead,
        out: &mut impl Write,
    ) -> Result<()> {
        let auth = grant.auth();
        let id = if let Some(existing) = session {
            SessionId::from(existing)
        } else {
            empty_workspace(workspace)?;
            let intent = fresh()?;
            let canonical = json!([
                "chat.create",
                workspace,
                self.config.harness.id,
                self.config.harness.model.model
            ])
            .to_string();
            let creation = self
                .store
                .create(
                    Intent {
                        credentials: auth,
                        id: &intent,
                        canonical: &canonical,
                    },
                    NewSession {
                        kind: core::SessionKind::Job,
                        workspace: Some(workspace.into()),
                        predecessor: None,
                    },
                    &mut IdSource,
                    &mut now_ms,
                )
                .map_err(Failure::store)?;
            creation
                .receipt
                .ok_or_else(|| Failure::unavailable("missing creation receipt"))?
                .session_id
        };
        let mut cursor = 0;
        loop {
            let snapshot = self.store.snapshot(auth, &id).map_err(Failure::store)?;
            while cursor < snapshot.seq {
                let page = self
                    .store
                    .events(auth, &id, cursor, 16, "chat")
                    .map_err(Failure::store)?;
                if page.events.is_empty() {
                    return Err(Failure::unavailable("incomplete journal"));
                }
                for event in page.events {
                    cursor = event.seq;
                    if event.kind == "transcript"
                        || event.kind == "turn.admitted"
                        || event.kind == "attempt.finished"
                        || event.kind == "attempt.unknown"
                        || event.kind == "writer.stopped"
                    {
                        writeln!(
                            out,
                            "{} {:?}",
                            event.kind,
                            Value::Object(event.data).to_string()
                        )
                        .map_err(terminal_error)?;
                    }
                }
            }
            let scope = format!(
                "Session {:?} | {} {:?} | subscription | text only | workspace {:?}",
                id.as_str(),
                self.config.harness.id.name(),
                self.config.harness.model.model,
                workspace
            );
            writeln!(out, "{scope}").map_err(terminal_error)?;
            if matches!(snapshot.writer, WriterState::Unproven { .. })
                || snapshot.attempt.as_ref().is_some_and(|a| {
                    matches!(
                        a.outcome,
                        None | Some(core::Outcome::Unknown | core::Outcome::Interrupted { .. })
                    )
                })
            {
                return Err(Failure::unavailable(
                    "previous turn or writer unresolved; no automatic retry",
                ));
            }
            if snapshot.attempt.as_ref().is_some_and(|a| {
                matches!(
                    a.outcome,
                    Some(core::Outcome::Failed { .. } | core::Outcome::Cancelled)
                )
            }) {
                return Err(Failure::unavailable(
                    "previous turn failed or was cancelled; no automatic retry",
                ));
            }
            if snapshot.admitted_turns > 0 && !self.workers.contains_key(&id) {
                writeln!(
                    out,
                    "History only: native continuity not verified. Start a new Session to chat."
                )
                .map_err(terminal_error)?;
                return Ok(());
            }
            let challenge = local::random()?;
            let Some(text) = confirm(input, out, &scope, &challenge[..8])? else {
                return Ok(());
            };
            empty_workspace(workspace)?;
            let worker_changed = self.pump() || self.store_unusable.is_some();
            let mut current = check_confirmation(&snapshot, worker_changed, || {
                self.store.snapshot(auth, &id).map_err(Failure::store)
            })?;
            if current.controller.is_none() {
                let intent = fresh()?;
                let canonical =
                    json!(["acquire", id.as_str(), current.revision, current.generation])
                        .to_string();
                self.store
                    .admit(
                        Intent {
                            credentials: auth,
                            id: &intent,
                            canonical: &canonical,
                        },
                        &id,
                        core::Command::Acquire {
                            generation: current.generation,
                            expected_revision: current.revision,
                        },
                        &mut IdSource,
                        &mut now_ms,
                    )
                    .map_err(Failure::store)?;
                current = self.store.snapshot(auth, &id).map_err(Failure::store)?;
            }
            let intent = fresh()?;
            let canonical = json!([
                "submit",
                id.as_str(),
                current.revision,
                current.generation,
                text
            ])
            .to_string();
            let turn = self
                .store
                .admit(
                    Intent {
                        credentials: auth,
                        id: &intent,
                        canonical: &canonical,
                    },
                    &id,
                    core::Command::Submit {
                        generation: current.generation,
                        expected_revision: current.revision,
                        input: text,
                    },
                    &mut IdSource,
                    &mut now_ms,
                )
                .map_err(Failure::store)?;
            for effect in turn.effects {
                self.effect(&id, grant, effect, SystemTime::now());
            }
            let deadline = Instant::now() + Duration::from_secs(300);
            while self
                .workers
                .get(&id)
                .is_some_and(|slot| slot.active.is_some())
            {
                check_turn_deadline(deadline, self.store_unusable.is_some())?;
                if !self.pump() {
                    std::thread::sleep(IDLE);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn admission_requires_unchanged_snapshot_and_worker() {
        let shown = core::Snapshot {
            id: SessionId::from("fixture"),
            kind: core::SessionKind::Job,
            workspace: Some("fixture".into()),
            predecessor: None,
            successor: None,
            revision: 1,
            seq: 1,
            controller: None,
            generation: 0,
            attempt: None,
            writer: WriterState::Absent,
            writer_counter: 0,
            admitted_turns: 0,
            reconciled: Default::default(),
        };
        assert!(check_confirmation(&shown, false, || Ok(shown.clone())).is_ok());
        assert_eq!(
            check_confirmation(&shown, true, || panic!("unusable store"))
                .unwrap_err()
                .message,
            "worker state changed; turn not sent"
        );
        let mut current = shown.clone();
        current.revision += 1;
        assert_eq!(
            check_confirmation(&shown, false, || Ok(current))
                .unwrap_err()
                .message,
            "stale confirmation"
        );
    }

    #[test]
    fn expired_or_unrecordable_turn_is_unresolved() {
        let now = Instant::now();
        let later = now + Duration::from_secs(300);
        assert!(check_turn_deadline(later, false).is_ok());
        for (deadline, unusable) in [(now, false), (later, true)] {
            assert_eq!(
                check_turn_deadline(deadline, unusable).unwrap_err().message,
                "turn unresolved; inspect Session before continuing"
            );
        }
    }

    #[test]
    fn slash_commands_never_reach_confirmation() {
        for text in [
            "/help\n/send\n12345678\n",
            "\n  /run\n/send\n12345678\n",
            " \u{feff} /help\n/send\n12345678\n",
        ] {
            let mut output = Vec::new();
            assert!(confirm(&mut text.as_bytes(), &mut output, "scope", "12345678").is_err());
            assert!(!String::from_utf8_lossy(&output).contains("to confirm"));
        }
    }

    #[test]
    fn confirmation_is_single_use_and_output_is_inert() {
        let mut input = &b"one\n\x1b[2J\n/send\n12345678\ntwo\n/send\n12345678\n"[..];
        let mut output = Vec::new();
        assert_eq!(
            confirm(&mut input, &mut output, "scope", "12345678")
                .ok()
                .flatten()
                .as_deref(),
            Some("one\n\x1b[2J")
        );
        assert!(!output.contains(&27));
        assert!(matches!(
            confirm(&mut input, &mut output, "scope", "87654321"),
            Ok(None)
        ));
        for text in [
            "paste\n/send\nyes\n",
            "no consent\n/send\n",
            "partial\n",
            "\u{feff}\n/send\n12345678\n",
        ] {
            assert!(matches!(
                confirm(&mut text.as_bytes(), &mut output, "scope", "12345678"),
                Ok(None)
            ));
        }
    }
}
