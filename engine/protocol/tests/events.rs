use vocs_engine_core as core;
use vocs_engine_protocol::EventLine;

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
            worker,
            OutcomeObserved {
                attempt: attempt(),
                outcome: core::Terminal::Completed,
            },
            include_str!("golden/events/attempt.finished.json"),
        ),
        (
            engine,
            ChannelLost {
                attempt: attempt(),
                generation: 4,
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
        let line = EventLine::from_core(&"s_01".into(), &event);
        assert_eq!(serde_json::to_string(&line).unwrap() + "\n", golden);
        assert_eq!(EventLine::decode(golden.as_bytes()).unwrap(), line);
    }
}
