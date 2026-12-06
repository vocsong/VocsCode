//! Convert between the typed wire contract and durable Session facts.
use vocs_engine_core::{self as core, Command, SessionId, WriterState};
use vocs_engine_protocol::{self as wire, ErrorCode, Operation, Reply, ReplyBody, Version};

use crate::config;

pub type WireResult<T> = Result<T, ErrorCode>;

pub fn route(target: &str, harness: &str, auth_route: &str) -> WireResult<()> {
    if target != config::TARGET || harness != config::HARNESS {
        return Err(ErrorCode::RunnerUnavailable);
    }
    if auth_route != config::AUTH_ROUTE {
        return Err(ErrorCode::AuthRouteUnknown);
    }
    Ok(())
}

pub fn mutation(op: &Operation) -> WireResult<(SessionId, Command)> {
    use Operation::*;
    let (id, command) = match op {
        ControllerAcquire {
            session_id,
            controller_generation,
            expected_revision,
        } => (
            session_id,
            Command::Acquire {
                generation: *controller_generation,
                expected_revision: *expected_revision,
            },
        ),
        ControllerTransfer {
            session_id,
            controller_generation,
            expected_revision,
            client_id,
        } => (
            session_id,
            Command::Transfer {
                generation: *controller_generation,
                expected_revision: *expected_revision,
                to: client_id.as_str().into(),
            },
        ),
        ControllerRelease {
            session_id,
            controller_generation,
            expected_revision,
        } => (
            session_id,
            Command::Release {
                generation: *controller_generation,
                expected_revision: *expected_revision,
            },
        ),
        TurnSubmit {
            session_id,
            controller_generation,
            expected_revision,
            input,
        } => (
            session_id,
            Command::Submit {
                generation: *controller_generation,
                expected_revision: *expected_revision,
                input: input.text.clone(),
            },
        ),
        SessionStop {
            session_id,
            controller_generation,
            attempt_id,
        } => (
            session_id,
            Command::Stop {
                generation: *controller_generation,
                attempt: attempt_id.as_str().into(),
            },
        ),
        SessionStopWorker {
            session_id,
            controller_generation,
            writer,
        } => (
            session_id,
            Command::StopWorker {
                generation: *controller_generation,
                writer: *writer,
            },
        ),
        SessionReconcile {
            session_id,
            controller_generation,
            reason,
            writer_stopped,
        } => (
            session_id,
            Command::Reconcile {
                generation: *controller_generation,
                reason: reason.clone(),
                writer_stopped: *writer_stopped,
            },
        ),
        ApprovalDecide {
            session_id,
            approval_id,
            attempt_id,
            decision,
        } => (
            session_id,
            Command::DecideApproval {
                approval: approval_id.as_str().into(),
                attempt: attempt_id.as_str().into(),
                decision: match decision {
                    wire::Decision::AllowOnce => core::Decision::AllowOnce,
                    wire::Decision::Deny => core::Decision::Deny,
                },
            },
        ),
        _ => return Err(ErrorCode::InvalidRequest),
    };
    Ok((id.as_str().into(), command))
}

pub fn snapshot_view(s: core::Snapshot) -> WireResult<wire::SessionView> {
    let attempt = s
        .attempt
        .map(|a| -> WireResult<_> {
            let approval = a
                .pending_approval
                .map(|a| -> WireResult<_> {
                    Ok(wire::ApprovalView {
                        approval_id: a.id.as_str().into(),
                        request: serde_json::from_str(&a.request)
                            .map_err(|_| ErrorCode::InvalidState)?,
                    })
                })
                .transpose()?;
            Ok(wire::AttemptView {
                attempt_id: a.id.as_str().into(),
                phase: match a.phase {
                    core::Phase::Admitted => wire::PhaseView::Admitted,
                    core::Phase::Starting => wire::PhaseView::Starting,
                    core::Phase::Running => wire::PhaseView::Running,
                    core::Phase::AwaitingApproval => wire::PhaseView::AwaitingApproval,
                },
                stop_requested: a.stop_requested.is_some(),
                pending_approval: approval,
                outcome: a.outcome.map(|outcome| match outcome {
                    core::Outcome::Completed => wire::OutcomeView::Completed {},
                    core::Outcome::Failed { reason } => wire::OutcomeView::Failed { reason },
                    core::Outcome::Cancelled => wire::OutcomeView::Cancelled {},
                    core::Outcome::Unknown => wire::OutcomeView::Unknown {},
                    core::Outcome::Interrupted {
                        reason,
                        writer_stopped,
                    } => wire::OutcomeView::Interrupted {
                        reason,
                        writer_stopped,
                    },
                }),
            })
        })
        .transpose()?;
    let writer = match s.writer {
        WriterState::Absent => wire::WriterView::Absent {},
        WriterState::Live {
            writer,
            stop_requested,
        } => wire::WriterView::Live {
            writer,
            stop_requested,
        },
        WriterState::Unproven { writer, reason } => wire::WriterView::Unproven { writer, reason },
    };
    Ok(wire::SessionView {
        session_id: s.id.as_str().into(),
        kind: kind_to_wire(s.kind),
        workspace: s.workspace,
        predecessor: s.predecessor.map(|s| s.as_str().into()),
        successor: s.successor.map(|s| s.as_str().into()),
        writer,
        revision: s.revision,
        seq: s.seq,
        controller: s.controller.map(|s| s.as_str().into()),
        controller_generation: s.generation,
        attempt,
    })
}

pub fn kind_to_core(kind: wire::SessionKind) -> core::SessionKind {
    match kind {
        wire::SessionKind::Bot => core::SessionKind::Bot,
        wire::SessionKind::Job => core::SessionKind::Job,
    }
}
pub fn kind_to_wire(kind: core::SessionKind) -> wire::SessionKind {
    match kind {
        core::SessionKind::Bot => wire::SessionKind::Bot,
        core::SessionKind::Job => wire::SessionKind::Job,
    }
}
pub fn decision_to_wire(decision: core::Decision) -> wire::Decision {
    match decision {
        core::Decision::AllowOnce => wire::Decision::AllowOnce,
        core::Decision::Deny => wire::Decision::Deny,
    }
}
pub fn reply(request_id: String, result: ReplyBody) -> Reply {
    Reply {
        v: Version,
        request_id,
        result,
    }
}

pub fn error(code: ErrorCode) -> ReplyBody {
    let message = match code {
        ErrorCode::UnsupportedProtocol => "unsupported protocol version",
        ErrorCode::InvalidRequest => "invalid request, cursor, or workspace",
        ErrorCode::NotAuthorized => "grant does not allow this operation",
        ErrorCode::StaleController => "controller or generation is stale",
        ErrorCode::RevisionConflict => "read the current session revision",
        ErrorCode::IntentPayloadConflict => "intent already belongs to a different request",
        ErrorCode::RunnerUnavailable => "requested target or harness is not available",
        ErrorCode::AuthRouteUnknown => "requested auth route is not supported",
        ErrorCode::RecoveryRequired => "session or store needs recovery",
        ErrorCode::InvalidState => "operation is not valid in the current state",
        ErrorCode::StaleAttempt => "attempt or writer is stale",
        ErrorCode::InvalidApproval => "approval is no longer actionable",
        ErrorCode::WorkspaceBusy => "workspace is fenced by a session",
        ErrorCode::LimitExceeded => "request or reply exceeds the size or session limit",
        ErrorCode::NotFound => "no authorized result found",
        _ => "request rejected",
    };
    ReplyBody::Error {
        code,
        message: message.into(),
    }
}
