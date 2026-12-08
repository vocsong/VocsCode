use rusqlite::{Connection, OptionalExtension, Row, params};
use vocs_engine_core::{
    self as core, Approval, Attempt, Decision, Event, EventKind, Observation, Outcome, Phase,
    Receipt, Session, SessionId, SessionKind, Snapshot, Terminal, WriterState,
};
use vocs_engine_protocol::{
    ActorView, EventLine, MAX_LINE_BYTES, Object, Reply, ReplyBody, Version,
};

use crate::{Error, EventPage, MAX_PAGE_EVENTS, Result};

pub(super) fn in_flight(db: &Connection) -> Result<Option<SessionId>> {
    Ok(db
        .prepare_cached("SELECT id FROM sessions WHERE in_flight=1 ORDER BY id LIMIT 1")?
        .query_row([], |r| Ok(r.get::<_, String>(0)?.into()))
        .optional()?)
}

pub(super) fn live_writer(db: &Connection) -> Result<Option<(SessionId, u64)>> {
    Ok(db
        .prepare_cached(
            "SELECT id,writer_counter FROM sessions WHERE writer='live' ORDER BY id LIMIT 1",
        )?
        .query_row([], |r| Ok((r.get::<_, String>(0)?.into(), unsigned(r, 1)?)))
        .optional()?)
}

pub(super) fn receipt(r: &Row<'_>) -> rusqlite::Result<Receipt> {
    Ok(Receipt {
        operation_id: r.get::<_, String>(0)?.into(),
        session_id: r.get::<_, String>(1)?.into(),
        revision: unsigned(r, 2)?,
        generation: unsigned(r, 3)?,
    })
}

pub(super) fn load(db: &Connection, id: &SessionId) -> Result<Session> {
    let mut stmt = db.prepare_cached("SELECT kind,workspace,predecessor,successor,seq,revision,controller,generation,attempt_id,admitted_turns,in_flight,writer,writer_reason,writer_counter,writer_stop_requested FROM sessions WHERE id=?1")?;
    let mut rows = stmt.query([id.as_str()])?;
    let r = rows.next()?.ok_or(core::Error::NotFound)?;
    let kind = match r.get_ref(0)?.as_str().ok() {
        Some("bot") => SessionKind::Bot,
        Some("job") => SessionKind::Job,
        _ => return Err(Error::CorruptFacts),
    };
    let attempt = r
        .get::<_, Option<String>>(8)?
        .map(|a| load_attempt(db, id, a))
        .transpose()?;
    if in_flight_attempt(attempt.as_ref()) != r.get::<_, bool>(10)? {
        return Err(Error::CorruptFacts);
    }
    let mut reconciled = std::collections::BTreeSet::new();
    let mut pending = db.prepare_cached(
        "SELECT id FROM attempts WHERE session_id=?1 AND awaiting_late=1 LIMIT ?2",
    )?;
    let mut late = pending.query(params![id.as_str(), integer(crate::MAX_TURNS + 1)?])?;
    while let Some(row) = late.next()? {
        reconciled.insert(row.get::<_, String>(0)?.into());
    }
    if reconciled.len() as u64 > crate::MAX_TURNS {
        return Err(Error::CorruptFacts);
    }
    let writer_counter = unsigned(r, 13)?;
    Ok(Snapshot {
        id: id.clone(),
        kind,
        workspace: r.get(1)?,
        predecessor: r.get::<_, Option<String>>(2)?.map(Into::into),
        successor: r.get::<_, Option<String>>(3)?.map(Into::into),
        seq: unsigned(r, 4)?,
        revision: unsigned(r, 5)?,
        controller: r.get::<_, Option<String>>(6)?.map(Into::into),
        generation: unsigned(r, 7)?,
        attempt,
        writer: match r.get_ref(11)?.as_str().ok() {
            Some("absent") => WriterState::Absent,
            Some("live") => WriterState::Live {
                writer: writer_counter,
                stop_requested: r.get(14)?,
            },
            Some("unproven") => WriterState::Unproven {
                writer: writer_counter,
                reason: r.get(12)?,
            },
            _ => return Err(Error::CorruptFacts),
        },
        writer_counter,
        admitted_turns: unsigned(r, 9)?,
        reconciled,
    }
    .into())
}

fn load_attempt(db: &Connection, session: &SessionId, id: String) -> Result<Attempt> {
    let mut stmt = db.prepare_cached("SELECT phase,outcome,reason,writer_stopped,stop_operation FROM attempts WHERE id=?1 AND session_id=?2")?;
    let mut rows = stmt.query(params![id, session.as_str()])?;
    let r = rows.next()?.ok_or(Error::CorruptFacts)?;
    let phase = match r.get_ref(0)?.as_str().ok() {
        Some("admitted") => Phase::Admitted,
        Some("starting") => Phase::Starting,
        Some("running") => Phase::Running,
        Some("awaiting_approval") => Phase::AwaitingApproval,
        _ => return Err(Error::CorruptFacts),
    };
    let outcome = match r.get::<_, Option<String>>(1)?.as_deref() {
        None => None,
        Some("unknown") => Some(Outcome::Unknown),
        Some("completed") => Some(Outcome::Completed),
        Some("cancelled") => Some(Outcome::Cancelled),
        Some("failed") => Some(Outcome::Failed { reason: r.get(2)? }),
        Some("interrupted") => Some(Outcome::Interrupted {
            reason: r.get(2)?,
            writer_stopped: r.get(3)?,
        }),
        _ => return Err(Error::CorruptFacts),
    };
    let stop_requested = r.get::<_, Option<String>>(4)?.map(|op| {
        db.prepare_cached("SELECT id,session_id,revision,generation FROM operations WHERE id=?1 AND session_id=?2")?.query_row(params![op, session.as_str()], receipt).optional()?.ok_or(Error::CorruptFacts)
    }).transpose()?;
    let pending_approval = db
        .prepare_cached(
            "SELECT id,handle,request FROM approvals WHERE attempt_id=?1 AND closed_ms IS NULL",
        )?
        .query_row([&id], |r| {
            Ok(Approval {
                id: r.get::<_, String>(0)?.into(),
                handle: r.get(1)?,
                request: r.get(2)?,
            })
        })
        .optional()?;
    if let Some(approval) = &pending_approval {
        stored_object(&approval.request)?;
    }
    Ok(Attempt {
        id: id.into(),
        phase,
        outcome,
        pending_approval,
        stop_requested,
    })
}

fn in_flight_attempt(a: Option<&Attempt>) -> bool {
    a.is_some_and(|a| a.outcome.is_none())
}

pub(super) fn check_workspace(db: &Connection, workspace: &str, session: &SessionId) -> Result<()> {
    let other: bool = db
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM workspaces WHERE workspace=?1 AND session_id<>?2)",
        )?
        .query_row(params![workspace, session.as_str()], |r| r.get(0))?;
    if other {
        return Err(core::Error::WorkspaceBusy.into());
    }
    Ok(())
}

pub(super) fn insert_session(
    db: &Connection,
    session: &Session,
    events: &[Event],
    now: u64,
) -> Result<()> {
    let s = session.snapshot();
    let kind = match s.kind {
        SessionKind::Bot => "bot",
        SessionKind::Job => "job",
    };
    db.prepare_cached(
        "INSERT INTO sessions (id,kind,workspace,predecessor,successor,seq,revision,controller,generation,attempt_id,admitted_turns,in_flight,created_ms,updated_ms) VALUES (?1,?2,?3,?4,NULL,?5,?6,NULL,?7,NULL,0,0,?8,?8)",
    )?
    .execute(params![
        s.id.as_str(),
        kind,
        s.workspace,
        s.predecessor.as_ref().map(SessionId::as_str),
        integer(s.seq)?,
        integer(s.revision)?,
        integer(s.generation)?,
        integer(now)?
    ])?;
    for event in events {
        append(db, &s.id, event)?;
    }
    Ok(())
}

pub(super) fn persist(db: &Connection, session: &mut Session, events: &[Event]) -> Result<()> {
    for event in events {
        let s = session.snapshot();
        let seq = s.seq;
        let revision = s.revision;
        let approval = s
            .attempt
            .as_ref()
            .and_then(|a| a.pending_approval.as_ref())
            .map(|p| p.id.clone());
        // Apply only core's facts. Match both counters before appending, including Superseded.
        core::apply(session, event);
        let s = session.snapshot();
        let attempt = s.attempt.as_ref();
        let (writer, writer_reason, writer_stop_requested) = match &s.writer {
            WriterState::Absent => ("absent", None, false),
            WriterState::Live { stop_requested, .. } => ("live", None, *stop_requested),
            WriterState::Unproven { reason, .. } => ("unproven", Some(reason.as_str()), false),
        };
        let changed = db.prepare_cached("UPDATE sessions SET writer=?13,writer_reason=?14,writer_counter=?15,writer_stop_requested=?16,successor=?4,seq=?5,revision=?6,controller=?7,generation=?8,attempt_id=?9,admitted_turns=?10,in_flight=?11,updated_ms=?12 WHERE id=?1 AND seq=?2 AND revision=?3")?.execute(params![s.id.as_str(), integer(seq)?, integer(revision)?, s.successor.as_ref().map(SessionId::as_str), integer(s.seq)?, integer(s.revision)?, s.controller.as_ref().map(core::ClientId::as_str), integer(s.generation)?, attempt.map(|a| a.id.as_str()), integer(s.admitted_turns)?, in_flight_attempt(attempt), integer(event.ts_ms)?, writer, writer_reason, integer(s.writer_counter)?, writer_stop_requested])?;
        if changed != 1 {
            return Err(core::Error::RevisionConflict.into());
        }
        append(db, &s.id, event)?;
        if let Some(id) = approval
            && attempt
                .and_then(|a| a.pending_approval.as_ref())
                .is_none_or(|p| p.id != id)
        {
            let decision = match event.kind {
                EventKind::ApprovalDecided {
                    decision: Decision::AllowOnce,
                    ..
                } => Some("allow_once"),
                EventKind::ApprovalDecided {
                    decision: Decision::Deny,
                    ..
                } => Some("deny"),
                _ => None,
            };
            let changed = db.prepare_cached("UPDATE approvals SET closed_ms=?2,decision=?3 WHERE id=?1 AND closed_ms IS NULL")?.execute(params![id.as_str(), integer(event.ts_ms)?, decision])?;
            expect_one(changed)?;
        }
        persist_attempt(db, s, event)?;
        if let EventKind::ApprovalOpened { attempt, approval } = &event.kind {
            db.prepare_cached("INSERT INTO approvals VALUES (?1,?2,?3,?4,?5,NULL,NULL)")?
                .execute(params![
                    approval.id.as_str(),
                    attempt.as_str(),
                    approval.handle,
                    approval.request,
                    integer(event.ts_ms)?
                ])?;
        }
        if let Some(path) = &s.workspace {
            if core::blocks_workspace(session) {
                check_workspace(db, path, &s.id)?;
                db.prepare_cached(
                    "INSERT INTO workspaces VALUES (?1,?2) ON CONFLICT(workspace) DO NOTHING",
                )?
                .execute(params![path, s.id.as_str()])?;
            } else {
                db.prepare_cached("DELETE FROM workspaces WHERE workspace=?1 AND session_id=?2")?
                    .execute(params![path, s.id.as_str()])?;
            }
        }
    }
    Ok(())
}

fn persist_attempt(db: &Connection, s: &Snapshot, event: &Event) -> Result<()> {
    let now = integer(event.ts_ms)?;
    match &event.kind {
        EventKind::TurnAdmitted { attempt, .. } => {
            db.prepare_cached("INSERT INTO attempts (id,session_id,phase,awaiting_late,created_ms,updated_ms) VALUES (?1,?2,'admitted',0,?3,?3)")?.execute(params![attempt.as_str(), s.id.as_str(), now])?;
        }
        EventKind::OutcomeObserved { attempt, outcome }
            if s.attempt.as_ref().is_none_or(|a| &a.id != attempt) =>
        {
            // Core accepted late evidence for a historical reconciled attempt.
            let outcome = Outcome::from(outcome.clone());
            let (kind, reason, _) = outcome_fields(Some(&outcome));
            let changed = db.prepare_cached("UPDATE attempts SET outcome=?3,reason=?4,writer_stopped=NULL,awaiting_late=0,updated_ms=?5 WHERE id=?1 AND session_id=?2 AND awaiting_late=1")?.execute(params![attempt.as_str(),s.id.as_str(),kind,reason,now])?;
            expect_one(changed)?;
        }
        EventKind::PhaseChanged { .. }
        | EventKind::ApprovalOpened { .. }
        | EventKind::ApprovalDecided { .. }
        | EventKind::StopRequested { .. }
        | EventKind::OutcomeObserved { .. }
        | EventKind::ChannelLost { .. }
        | EventKind::Reconciled { .. } => {
            let a = s.attempt.as_ref().ok_or(Error::CorruptFacts)?;
            let phase = match a.phase {
                Phase::Admitted => "admitted",
                Phase::Starting => "starting",
                Phase::Running => "running",
                Phase::AwaitingApproval => "awaiting_approval",
            };
            let (kind, reason, stopped) = outcome_fields(a.outcome.as_ref());
            let changed = db.prepare_cached("UPDATE attempts SET phase=?3,stop_operation=?4,outcome=?5,reason=?6,writer_stopped=?7,awaiting_late=?8,updated_ms=?9 WHERE id=?1 AND session_id=?2")?.execute(params![a.id.as_str(),s.id.as_str(),phase,a.stop_requested.as_ref().map(|r| r.operation_id.as_str()),kind,reason,stopped,s.reconciled.contains(&a.id),now])?;
            expect_one(changed)?;
        }
        _ => {}
    }
    Ok(())
}

fn outcome_fields(outcome: Option<&Outcome>) -> (Option<&'static str>, Option<&str>, Option<bool>) {
    match outcome {
        None => (None, None, None),
        Some(Outcome::Completed) => (Some("completed"), None, None),
        Some(Outcome::Failed { reason }) => (Some("failed"), Some(reason), None),
        Some(Outcome::Cancelled) => (Some("cancelled"), None, None),
        Some(Outcome::Unknown) => (Some("unknown"), None, None),
        Some(Outcome::Interrupted {
            reason,
            writer_stopped,
        }) => (Some("interrupted"), Some(reason), Some(*writer_stopped)),
    }
}

fn expect_one(changed: usize) -> Result<()> {
    if changed == 1 {
        Ok(())
    } else {
        Err(Error::CorruptFacts)
    }
}

fn append(db: &Connection, id: &SessionId, event: &Event) -> Result<()> {
    let line = EventLine::from_core(id, event).map_err(|_| Error::CorruptFacts)?;
    if matches!(line.actor, ActorView::Client { .. })
        && encoded_size(&line)? > event_budget("")? - 6 * MAX_CORRELATION_CHARS
    {
        return Err(core::Error::LimitExceeded.into());
    }
    let (actor, actor_id) = match &line.actor {
        ActorView::Client { id } => ("client", Some(id)),
        ActorView::Worker { id } => ("worker", Some(id)),
        ActorView::Engine { .. } => ("engine", None),
    };
    let data = serde_json::to_string(&line.data).map_err(|_| Error::CorruptFacts)?;
    db.prepare_cached("INSERT INTO events VALUES (?1,?2,?3,?4,?5,?6,?7,?8)")?
        .execute(params![
            id.as_str(),
            integer(line.seq)?,
            integer(line.revision)?,
            integer(line.ts_ms)?,
            actor,
            actor_id,
            line.kind,
            data
        ])?;
    Ok(())
}

pub(super) fn validate_observation(observation: &Observation) -> Result<()> {
    // These are bounds of the validated worker message, not cumulative admission quotas.
    let (text, object) = match observation {
        Observation::Transcript(s) => (None, Some(s)),
        Observation::ApprovalRequested { handle, request } => (Some(handle), Some(request)),
        Observation::DispatchFailed { reason }
        | Observation::ProtocolFailed { reason }
        | Observation::Finished(Terminal::Failed { reason }) => (Some(reason), None),
        _ => return Ok(()),
    };
    if text.is_some_and(|s| s.len() > MAX_LINE_BYTES)
        || object
            .is_some_and(|s| s.len() > MAX_LINE_BYTES || serde_json::from_str::<Object>(s).is_err())
    {
        return Err(core::Error::InvalidRequest.into());
    }
    Ok(())
}

fn stored_object(text: &str) -> Result<Object> {
    serde_json::from_str(text).map_err(|_| Error::CorruptFacts)
}

const MAX_CORRELATION_CHARS: usize = core::MAX_INTENT_CHARS;

// The caller checks the character bound before computing the budget. A JSON character
// takes at most six bytes (a control character escaped as \u0000).
fn event_budget(request_id: &str) -> Result<usize> {
    let empty = Reply {
        v: Version,
        request_id: request_id.into(),
        result: ReplyBody::Events { events: vec![] },
    };
    MAX_LINE_BYTES
        .checked_sub(
            serde_json::to_vec(&empty)
                .map_err(|_| Error::CorruptFacts)?
                .len()
                + 1,
        )
        .ok_or(Error::CorruptFacts)
}
fn encoded_size(line: &EventLine) -> Result<usize> {
    Ok(serde_json::to_vec(line)
        .map_err(|_| Error::CorruptFacts)?
        .len())
}

pub(super) fn page(
    db: &Connection,
    id: &SessionId,
    after: u64,
    count: usize,
    request_id: &str,
) -> Result<EventPage> {
    if !(1..=MAX_PAGE_EVENTS).contains(&count) {
        return Err(core::Error::InvalidRequest.into());
    }
    let high_water = db
        .prepare_cached("SELECT seq FROM sessions WHERE id=?1")?
        .query_row([id.as_str()], |r| unsigned(r, 0))
        .optional()?
        .ok_or(core::Error::NotFound)?;
    if after > high_water {
        return Err(Error::CursorAhead { high_water });
    }
    if request_id.is_empty()
        || request_id.chars().take(MAX_CORRELATION_CHARS + 1).count() > MAX_CORRELATION_CHARS
    {
        return Err(core::Error::InvalidRequest.into());
    }
    let mut budget = event_budget(request_id)?;
    let mut events = Vec::new();
    let mut stmt = db.prepare_cached("SELECT seq,revision,ts_ms,actor_type,actor_id,kind,data FROM events WHERE session_id=?1 AND seq>?2 ORDER BY seq LIMIT ?3")?;
    let mut rows = stmt.query(params![id.as_str(), integer(after)?, count as i64])?;
    let mut expected = after;
    let mut cut_for_bytes = false;
    while let Some(row) = rows.next()? {
        let seq = unsigned(row, 0)?;
        if expected.checked_add(1) != Some(seq) || seq > high_water {
            return Err(Error::CorruptFacts);
        }
        let actor_id: Option<String> = row.get(4)?;
        let actor = match (row.get_ref(3)?.as_str().ok(), actor_id) {
            (Some("engine"), None) => ActorView::Engine { id: () },
            (Some("client"), Some(id)) => ActorView::Client { id },
            (Some("worker"), Some(id)) => ActorView::Worker { id },
            _ => return Err(Error::CorruptFacts),
        };
        let line = EventLine {
            v: Version,
            session_id: id.as_str().into(),
            seq,
            revision: unsigned(row, 1)?,
            ts_ms: unsigned(row, 2)?,
            actor,
            kind: row.get(5)?,
            data: stored_object(row.get_ref(6)?.as_str().map_err(|_| Error::CorruptFacts)?)?,
        };
        let payload_field = match line.kind.as_str() {
            "transcript" => Some("event"),
            "approval.requested" => Some("request"),
            _ => None,
        };
        if let Some(field) = payload_field
            && !line
                .data
                .get(field)
                .is_some_and(serde_json::Value::is_object)
        {
            return Err(Error::CorruptFacts);
        }
        let bytes = encoded_size(&line)? + usize::from(!events.is_empty());
        if bytes > budget {
            if events.is_empty() {
                return Err(if matches!(line.actor, ActorView::Client { .. }) {
                    Error::CorruptFacts
                } else {
                    Error::EventDoesNotFit
                });
            }
            cut_for_bytes = true;
            break;
        }
        budget -= bytes;
        events.push(line);
        expected = seq;
    }
    if !cut_for_bytes && events.len() < count && expected < high_water {
        return Err(Error::CorruptFacts);
    }
    Ok(EventPage { events, high_water })
}

pub(super) fn integer(value: u64) -> Result<i64> {
    i64::try_from(value).map_err(|_| core::Error::InvalidState.into())
}

fn unsigned(row: &Row<'_>, idx: usize) -> rusqlite::Result<u64> {
    let value = row.get::<_, i64>(idx)?;
    u64::try_from(value).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(idx, value))
}
