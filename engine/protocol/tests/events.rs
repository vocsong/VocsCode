use vocs_engine_core as core;
use vocs_engine_protocol::{ErrorCode, EventLine};

#[test]
fn malformed_stored_payload_is_not_rendered_as_an_empty_object() {
    for payload in ["[]", "null", "false", "invalid JSON"] {
        let attempt = core::AttemptId::from("r_01");
        for kind in [
            core::EventKind::Transcript {
                attempt: attempt.clone(),
                payload: payload.into(),
            },
            core::EventKind::ApprovalOpened {
                attempt: attempt.clone(),
                approval: core::Approval {
                    id: "a_01".into(),
                    handle: "private".into(),
                    request: payload.into(),
                },
            },
        ] {
            let event = core::Event {
                seq: 4,
                revision: 3,
                ts_ms: 2,
                actor: core::Actor::Worker(attempt.clone()),
                kind,
            };
            assert_eq!(
                EventLine::from_core(&"s_01".into(), &event),
                Err(ErrorCode::InvalidRequest)
            );
        }
    }
}

#[test]
fn core_events_produce_the_client_goldens() {
    use core::EventKind::*;
    let client = core::Actor::Client("client_1".into());
    let worker = core::Actor::Worker("r_02".into());
    let engine = core::Actor::Engine;
    let attempt = || core::AttemptId::from("r_02");
    let approval = || core::ApprovalId::from("a_09");
    let cases = [
        (
            engine.clone(),
            WriterStarted { writer: 2 },
            include_str!("golden/events/writer.started.json"),
        ),
        (
            client.clone(),
            WriterStopRequested { writer: 2 },
            include_str!("golden/events/writer.stop_requested.json"),
        ),
        (
            engine.clone(),
            WriterStopped {
                writer: 2,
                proven: false,
                reason: "engine restarted".into(),
            },
            include_str!("golden/events/writer.stopped.json"),
        ),
        (
            engine.clone(),
            WriterReportIgnored {
                writer: 1,
                proven: true,
                reason: "old tree exited".into(),
            },
            include_str!("golden/events/writer.report_ignored.json"),
        ),
        (
            client.clone(),
            WriterReconciled {
                reason: "exit confirmed".into(),
            },
            include_str!("golden/events/writer.reconciled.json"),
        ),
        (
            client.clone(),
            SessionCreated {
                kind: core::SessionKind::Job,
                workspace: Some("fixture".into()),
                predecessor: None,
            },
            include_str!("golden/events/session.created.json"),
        ),
        (
            client.clone(),
            Superseded {
                successor: "s_02".into(),
            },
            include_str!("golden/events/session.superseded.json"),
        ),
        (
            client.clone(),
            ControlChanged {
                controller: Some("client_1".into()),
                generation: 3,
            },
            include_str!("golden/events/control.changed.json"),
        ),
        (
            client.clone(),
            TurnAdmitted {
                attempt: attempt(),
                input: "Run the offline fixture".into(),
            },
            include_str!("golden/events/turn.admitted.json"),
        ),
        (
            engine.clone(),
            PhaseChanged {
                attempt: attempt(),
                phase: core::Phase::Starting,
            },
            include_str!("golden/events/attempt.phase.json"),
        ),
        (
            worker.clone(),
            Transcript {
                attempt: attempt(),
                payload: r#"{"type":"status","status":"running"}"#.into(),
            },
            include_str!("golden/events/transcript.json"),
        ),
        (
            worker.clone(),
            ApprovalOpened {
                attempt: attempt(),
                approval: core::Approval {
                    id: approval(),
                    handle: "private-worker-handle".into(),
                    request: r#"{"title":"Write file"}"#.into(),
                },
            },
            include_str!("golden/events/approval.requested.json"),
        ),
        (
            client.clone(),
            ApprovalDecided {
                attempt: attempt(),
                approval: approval(),
                decision: core::Decision::AllowOnce,
            },
            include_str!("golden/events/approval.decided.json"),
        ),
        (
            client.clone(),
            StopRequested {
                attempt: attempt(),
                receipt: core::Receipt {
                    operation_id: "op_42".into(),
                    session_id: "s_01".into(),
                    revision: 7,
                    generation: 3,
                },
            },
            include_str!("golden/events/stop.requested.json"),
        ),
        (
            worker.clone(),
            OutcomeObserved {
                attempt: attempt(),
                outcome: core::Terminal::Completed,
            },
            include_str!("golden/events/attempt.finished.json"),
        ),
        (
            worker.clone(),
            OutcomeObserved {
                attempt: attempt(),
                outcome: core::Terminal::Cancelled,
            },
            include_str!("golden/events/attempt.finished.cancelled.json"),
        ),
        (
            worker,
            OutcomeObserved {
                attempt: attempt(),
                outcome: core::Terminal::Failed {
                    reason: "worker failed".into(),
                },
            },
            include_str!("golden/events/attempt.finished.failed.json"),
        ),
        (
            engine,
            ChannelLost {
                attempt: attempt(),
                generation: 4,
                reason: "worker channel lost".into(),
            },
            include_str!("golden/events/attempt.unknown.json"),
        ),
        (
            client,
            Reconciled {
                attempt: attempt(),
                reason: "writer stopped".into(),
                writer_stopped: true,
            },
            include_str!("golden/events/attempt.reconciled.json"),
        ),
    ];
    for (actor, kind, golden) in cases {
        let event = core::Event {
            seq: 14,
            revision: 7,
            ts_ms: 1796562949194,
            actor,
            kind,
        };
        let line = EventLine::from_core(&"s_01".into(), &event).unwrap();
        assert_eq!(serde_json::to_string(&line).unwrap() + "\n", golden);
        assert_eq!(EventLine::decode(golden.as_bytes()).unwrap(), line);
    }
}
