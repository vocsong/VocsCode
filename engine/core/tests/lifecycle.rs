use vocs_engine_core::*;

#[derive(Default)]
struct Counter(u64);
impl Ids for Counter {
    fn next(&mut self, kind: IdKind) -> String {
        self.0 += 1;
        format!("{kind:?}-{}", self.0)
    }
}

const OWNER: Access = Access {
    view: true,
    control: true,
    approve: true,
};
const VIEWER: Access = Access {
    view: true,
    control: false,
    approve: false,
};

struct Fixture {
    session: Session,
    ids: Counter,
    limits: Limits,
    now: u64,
}
impl Fixture {
    fn new() -> Self {
        let mut ids = Counter::default();
        let session = create_for_test(SessionKind::Job, Some("workspace"), None, &mut ids)
            .unwrap()
            .session
            .unwrap();
        Self {
            session,
            ids,
            limits: Limits::default(),
            now: 1000,
        }
    }
    fn step(&mut self, input: Input<'_>) -> Result<Transition, Error> {
        self.now += 10;
        let t = decide(
            &self.session,
            input,
            Context {
                ids: &mut self.ids,
                now_ms: self.now,
                limits: self.limits,
            },
        )?;
        for event in &t.events {
            apply(&mut self.session, event);
        }
        Ok(t)
    }
    fn request(
        &mut self,
        who: &str,
        access: Access,
        intent: &str,
        canonical: &str,
        command: Command,
        stored: Option<&StoredOperation>,
    ) -> Result<Transition, Error> {
        let id = ClientId::from(who);
        let intent = IntentId::new(intent).unwrap();
        self.step(Input::Client {
            client: &id,
            access,
            intent: &intent,
            canonical,
            command,
            stored,
        })
    }
    fn owner(&mut self, intent: &str, command: Command) -> Result<Transition, Error> {
        self.request("alice", OWNER, intent, intent, command, None)
    }
    fn acquire(&mut self) {
        self.owner(
            "acquire",
            Command::Acquire {
                generation: self.session.snapshot().generation,
                expected_revision: self.session.snapshot().revision,
            },
        )
        .unwrap();
    }
    fn submit(&mut self, intent: &str, text: &str) -> Result<Transition, Error> {
        self.owner(
            intent,
            Command::Submit {
                generation: self.session.snapshot().generation,
                expected_revision: self.session.snapshot().revision,
                input: text.into(),
            },
        )
    }
    fn attempt(&self) -> AttemptId {
        self.session.snapshot().attempt.as_ref().unwrap().id.clone()
    }
    fn worker(&mut self, observation: Observation) -> Result<Transition, Error> {
        self.step(Input::Worker {
            attempt: &self.attempt(),
            observation,
        })
    }
    fn running(&mut self) {
        self.acquire();
        self.submit("turn", "hello").unwrap();
        self.step(Input::WriterStarted).unwrap();
        self.worker(Observation::Starting).unwrap();
        self.worker(Observation::Running).unwrap();
    }
}

#[test]
fn starting_requires_a_durable_writer_intent() {
    let mut f = Fixture::new();
    f.acquire();
    f.submit("turn", "hello").unwrap();
    assert_eq!(f.worker(Observation::Starting), Err(Error::InvalidState));
}

fn successor_of(f: &mut Fixture) -> Result<Creation, Error> {
    create_for_test(
        SessionKind::Job,
        Some("workspace"),
        Some(&f.session),
        &mut f.ids,
    )
}

#[test]
fn idle_worker_stop_is_admitted_once_and_blocks_submit_until_observed() {
    let mut f = Fixture::new();
    f.running();
    let stop = |generation, writer| Command::StopWorker { generation, writer };
    assert_eq!(f.owner("busy", stop(1, 1)), Err(Error::InvalidState));
    f.worker(Observation::Finished(Terminal::Completed))
        .unwrap();
    assert_eq!(
        f.request("alice", VIEWER, "viewer", "viewer", stop(1, 1), None),
        Err(Error::NotAuthorized)
    );
    assert_eq!(
        f.owner("wrong-generation", stop(0, 1)),
        Err(Error::StaleController)
    );
    for writer in [0, 2] {
        assert_eq!(
            f.owner("unissued", stop(1, writer)),
            Err(Error::InvalidRequest)
        );
    }
    let prior = f.session.snapshot().revision;
    let admitted = f.owner("stop", stop(1, 1)).unwrap();
    let [event] = admitted.events.as_slice() else {
        panic!("expected a stop request")
    };
    assert_eq!(event.kind, EventKind::WriterStopRequested { writer: 1 });
    assert_eq!(event.actor, Actor::Client("alice".into()));
    assert_eq!(event.revision, prior + 1);
    assert_eq!(admitted.effects, [Effect::StopWriter { writer: 1 }]);
    assert_eq!(
        f.session.snapshot().writer,
        WriterState::Live {
            writer: 1,
            stop_requested: true
        }
    );
    assert_eq!(f.submit("too-early", "next"), Err(Error::InvalidState));
    let duplicate = f.owner("another-stop", stop(1, 1)).unwrap();
    assert!(duplicate.is_new && duplicate.events.is_empty() && duplicate.effects.is_empty());
    assert_eq!(duplicate.receipt.as_ref().unwrap().revision, event.revision);
    assert_ne!(duplicate.receipt, admitted.receipt);
    f.step(Input::WriterStopped {
        writer: 1,
        proven: true,
        reason: "exited".into(),
    })
    .unwrap();
    assert_eq!(
        f.session.snapshot().attempt.as_ref().unwrap().outcome,
        Some(Outcome::Completed)
    );
    assert_eq!(f.owner("absent", stop(1, 1)), Err(Error::InvalidState));
    let stored = StoredOperation {
        canonical: "stop".into(),
        receipt: admitted.receipt.unwrap(),
    };
    let retry = f
        .request("alice", OWNER, "stop", "stop", stop(1, 1), Some(&stored))
        .unwrap();
    assert_eq!(retry.receipt, Some(stored.receipt));
    assert!(!retry.is_new && retry.events.is_empty() && retry.effects.is_empty());
    f.submit("next", "next").unwrap();
    f.step(Input::WriterStarted).unwrap();
    assert_eq!(f.owner("stale", stop(1, 1)), Err(Error::StaleAttempt));
    f.step(Input::ChannelLost {
        attempt: &f.attempt(),
    })
    .unwrap();
    f.acquire();
    assert_eq!(f.owner("uncertain", stop(3, 2)), Err(Error::InvalidState));
}

#[test]
fn completed_turn_keeps_live_writer_but_allows_its_next_turn() {
    let mut f = Fixture::new();
    f.running();
    f.worker(Observation::Finished(Terminal::Completed))
        .unwrap();
    assert_eq!(
        f.session.snapshot().writer,
        WriterState::Live {
            writer: 1,
            stop_requested: false
        }
    );
    assert!(matches!(successor_of(&mut f), Err(Error::WorkspaceBusy)));
    f.submit("next", "next").unwrap();
    f.worker(Observation::Starting).unwrap();
    f.worker(Observation::Running).unwrap();
    f.worker(Observation::Finished(Terminal::Completed))
        .unwrap();
    let before = f.session.snapshot().revision;
    let stopped = f
        .step(Input::WriterStopped {
            writer: 1,
            proven: true,
            reason: "exited".into(),
        })
        .unwrap();
    assert_eq!(stopped.events[0].actor, Actor::Engine);
    assert_eq!(stopped.events[0].ts_ms, f.now);
    assert_eq!(stopped.events[0].revision, before + 1);
    assert!(successor_of(&mut f).is_ok());
}

#[test]
fn channel_loss_fences_writer_before_reconcile_and_allows_late_cleanup() {
    for (confirmed, proven) in [(false, false), (true, true)] {
        let mut f = Fixture::new();
        f.running();
        f.step(Input::ChannelLost {
            attempt: &f.attempt(),
        })
        .unwrap();
        assert_eq!(
            f.session.snapshot().writer,
            WriterState::Unproven {
                writer: 1,
                reason: "worker channel lost".into()
            }
        );
        f.acquire();
        assert_eq!(f.submit("blocked", "next"), Err(Error::RecoveryRequired));
        f.owner(
            "reconcile",
            Command::Reconcile {
                generation: 3,
                reason: "owner inspected".into(),
                writer_stopped: confirmed,
            },
        )
        .unwrap();
        if !confirmed {
            assert_eq!(
                f.submit("still blocked", "next"),
                Err(Error::RecoveryRequired)
            );
            f.step(Input::WriterStopped {
                writer: 1,
                proven: true,
                reason: "tree exited".into(),
            })
            .unwrap();
            // Interrupted { writer_stopped: false } still fences the attempt after the writer is absent.
            f.owner(
                "confirm",
                Command::Reconcile {
                    generation: 3,
                    reason: "confirmed".into(),
                    writer_stopped: true,
                },
            )
            .unwrap();
        }
        assert_eq!(f.session.snapshot().writer, WriterState::Absent);
        let absent_report = f
            .step(Input::WriterStopped {
                writer: 1,
                proven,
                reason: "old report before restart".into(),
            })
            .unwrap();
        assert!(matches!(
            absent_report.events[0].kind,
            EventKind::WriterReportIgnored { writer: 1, .. }
        ));
        assert_eq!(f.session.snapshot().writer, WriterState::Absent);
        f.submit("next", "next").unwrap();
        assert_eq!(f.worker(Observation::Starting), Err(Error::InvalidState));
        let started = f.step(Input::WriterStarted).unwrap();
        assert_eq!(
            started.events[0].kind,
            EventKind::WriterStarted { writer: 2 }
        );
        f.worker(Observation::Starting).unwrap();
        f.worker(Observation::Running).unwrap();
        let before = f.session.snapshot().clone();
        let reason = "old worker cleanup".to_owned();
        let ignored = f
            .step(Input::WriterStopped {
                writer: 1,
                proven,
                reason: reason.clone(),
            })
            .unwrap();
        assert_eq!(
            ignored.events[0].kind,
            EventKind::WriterReportIgnored {
                writer: 1,
                proven,
                reason
            }
        );
        let mut expected = before;
        expected.seq += 1;
        assert_eq!(f.session.snapshot(), &expected);
        assert_eq!(
            f.session.snapshot().writer,
            WriterState::Live {
                writer: 2,
                stop_requested: false
            }
        );
        f.worker(Observation::Finished(Terminal::Completed))
            .unwrap();
        assert!(blocks_workspace(&f.session));
        assert!(matches!(successor_of(&mut f), Err(Error::WorkspaceBusy)));
    }
}

#[test]
fn current_writer_needs_attempt_fence_and_unissued_numbers_are_rejected() {
    let mut f = Fixture::new();
    f.running();
    let report = |writer| Input::WriterStopped {
        writer,
        proven: true,
        reason: "exit proven".into(),
    };
    assert_eq!(f.step(report(0)), Err(Error::InvalidRequest));
    assert_eq!(f.step(report(2)), Err(Error::InvalidRequest));
    assert_eq!(f.step(report(1)), Err(Error::InvalidState));
    assert_eq!(
        f.session.snapshot().writer,
        WriterState::Live {
            writer: 1,
            stop_requested: false
        }
    );
    f.step(Input::ChannelLost {
        attempt: &f.attempt(),
    })
    .unwrap();
    let stopped = f.step(report(1)).unwrap();
    assert_eq!(
        stopped.events[0].kind,
        EventKind::WriterStopped {
            writer: 1,
            proven: true,
            reason: "exit proven".into()
        }
    );
    assert_eq!(f.session.snapshot().writer, WriterState::Absent);
    assert_eq!(f.step(report(2)), Err(Error::InvalidRequest));
}

#[test]
fn writer_intent_requires_pending_dispatch_on_an_unsuperseded_session() {
    let mut f = Fixture::new();
    assert_eq!(f.step(Input::WriterStarted), Err(Error::InvalidState));
    f.acquire();
    f.submit("turn", "hello").unwrap();
    let pending = f.session.snapshot().clone();
    f.step(Input::ChannelLost {
        attempt: &f.attempt(),
    })
    .unwrap();
    assert_eq!(f.step(Input::WriterStarted), Err(Error::InvalidState));
    f.session = pending.clone().into();
    f.worker(Observation::DispatchFailed {
        reason: "no worker".into(),
    })
    .unwrap();
    assert_eq!(f.step(Input::WriterStarted), Err(Error::InvalidState));
    let mut wrong_phase = pending.clone();
    wrong_phase.attempt.as_mut().unwrap().phase = Phase::Starting;
    f.session = wrong_phase.into();
    assert_eq!(f.step(Input::WriterStarted), Err(Error::InvalidState));
    // Isolate the successor predicate from the other start preconditions.
    let mut superseded = pending;
    superseded.successor = Some("successor".into());
    f.session = superseded.into();
    assert_eq!(f.step(Input::WriterStarted), Err(Error::InvalidState));
}

#[test]
fn writer_transitions_refuse_wrong_state_and_accept_updated_stop_proof() {
    let mut f = Fixture::new();
    let stop = || Input::WriterStopped {
        writer: 1,
        proven: false,
        reason: "exit unproven".into(),
    };
    assert_eq!(f.step(stop()), Err(Error::InvalidRequest));
    f.acquire();
    f.submit("turn", "hello").unwrap();
    let before = f.session.snapshot().revision;
    let started = f.step(Input::WriterStarted).unwrap();
    assert_eq!(started.events[0].actor, Actor::Engine);
    assert_eq!(started.events[0].ts_ms, f.now);
    assert_eq!(started.events[0].revision, before + 1);
    assert_eq!(f.step(Input::WriterStarted), Err(Error::InvalidState));
    f.step(Input::ChannelLost {
        attempt: &f.attempt(),
    })
    .unwrap();
    f.step(stop()).unwrap();
    assert_eq!(f.step(Input::WriterStarted), Err(Error::InvalidState));
    f.step(stop()).unwrap();
    // Exercise the Starting guard directly with an admitted attempt and an unproven writer.
    let mut snapshot = f.session.snapshot().clone();
    snapshot.attempt.as_mut().unwrap().outcome = None;
    f.session = snapshot.into();
    assert_eq!(f.worker(Observation::Starting), Err(Error::InvalidState));
}

#[test]
fn failed_dispatch_with_unproven_cleanup_blocks_until_writer_reconciled() {
    let mut f = Fixture::new();
    f.acquire();
    f.submit("turn", "hello").unwrap();
    f.step(Input::WriterStarted).unwrap();
    f.worker(Observation::Starting).unwrap();
    f.worker(Observation::DispatchFailed {
        reason: "ready timed out".into(),
    })
    .unwrap();
    f.step(Input::WriterStopped {
        writer: 1,
        proven: false,
        reason: "exit unproven".into(),
    })
    .unwrap();
    assert!(matches!(successor_of(&mut f), Err(Error::WorkspaceBusy)));
    assert_eq!(f.submit("next", "next"), Err(Error::RecoveryRequired));
    let reconcile = |writer_stopped| Command::Reconcile {
        generation: 1,
        reason: "operator checked".into(),
        writer_stopped,
    };
    assert_eq!(
        f.owner("unconfirmed", reconcile(false)),
        Err(Error::InvalidState)
    );
    f.owner("confirmed", reconcile(true)).unwrap();
    assert_eq!(f.session.snapshot().writer, WriterState::Absent);
    assert_eq!(
        f.session.snapshot().attempt.as_ref().unwrap().outcome,
        Some(Outcome::Failed {
            reason: "ready timed out".into()
        })
    );
    assert!(successor_of(&mut f).is_ok());
    assert!(f.submit("next", "next").is_ok());
}

#[test]
fn stop_survives_a_worker_approval_arriving_first() {
    let mut f = Fixture::new();
    f.running();
    let stop = Command::Stop {
        generation: 1,
        attempt: f.attempt(),
    };
    f.worker(Observation::ApprovalRequested {
        handle: "worker-handle".into(),
        request: "{}".into(),
    })
    .unwrap();
    let first = f.owner("stop", stop.clone()).unwrap();
    assert!(matches!(
        first.effects.as_slice(),
        [Effect::RequestStop { .. }]
    ));
    let repeat = f.owner("other-stop", stop.clone()).unwrap();
    f.worker(Observation::Finished(Terminal::Completed))
        .unwrap();
    assert_ne!(first.receipt, repeat.receipt);
    assert!(repeat.is_new && repeat.events.is_empty() && repeat.effects.is_empty());
    let attempt = f.session.snapshot().attempt.as_ref().unwrap();
    assert!(attempt.stop_requested.is_some());
    assert_eq!(attempt.outcome, Some(Outcome::Completed));
    assert_eq!(
        f.owner("finished-stop", stop.clone()),
        Err(Error::InvalidState)
    );
    let stored = StoredOperation {
        canonical: "other-stop".into(),
        receipt: repeat.receipt.unwrap(),
    };
    f.submit("next-turn", "next").unwrap();
    let retry = f
        .request(
            "alice",
            VIEWER,
            "other-stop",
            "other-stop",
            stop.clone(),
            Some(&stored),
        )
        .unwrap();
    assert_eq!(retry.receipt, Some(stored.receipt));
    assert!(!retry.is_new && retry.events.is_empty() && retry.effects.is_empty());
    assert_eq!(f.owner("old-attempt", stop), Err(Error::StaleAttempt));
    assert!(
        f.session
            .snapshot()
            .attempt
            .as_ref()
            .unwrap()
            .stop_requested
            .is_none()
    );
}

#[test]
fn lost_reply_after_handoff_is_readable_but_does_not_dispatch() {
    let mut f = Fixture::new();
    f.acquire();
    let command = Command::Submit {
        generation: 1,
        expected_revision: 2,
        input: "hello".into(),
    };
    let admitted = f
        .request("alice", OWNER, "submit", "same", command.clone(), None)
        .unwrap();
    let attempt = f.attempt();
    assert!(format!("{:?}", admitted.events[0].kind).contains("hello"));
    assert_eq!(
        admitted.effects,
        [Effect::Dispatch {
            attempt,
            input: "hello".into()
        }]
    );
    let stored = StoredOperation {
        canonical: "same".into(),
        receipt: admitted.receipt.unwrap(),
    };
    f.step(Input::WriterStarted).unwrap();
    f.worker(Observation::Starting).unwrap();
    f.worker(Observation::Running).unwrap();
    let open = f
        .worker(Observation::ApprovalRequested {
            handle: "h".into(),
            request: "{}".into(),
        })
        .unwrap();
    let transfer = Command::Transfer {
        generation: 1,
        expected_revision: 5,
        to: "bob".into(),
    };
    assert_eq!(
        f.owner("handoff", transfer)
            .unwrap()
            .receipt
            .unwrap()
            .generation,
        2
    );
    let duplicate = f
        .request(
            "alice",
            VIEWER,
            "submit",
            "same",
            command.clone(),
            Some(&stored),
        )
        .unwrap();
    assert!(!duplicate.is_new && duplicate.effects.is_empty() && duplicate.events.is_empty());
    assert_eq!(duplicate.receipt, Some(stored.receipt.clone()));
    assert_eq!(
        f.request(
            "alice",
            Access::default(),
            "submit",
            "same",
            command.clone(),
            Some(&stored)
        ),
        Err(Error::NotAuthorized)
    );
    assert_eq!(
        f.request(
            "alice",
            VIEWER,
            "submit",
            "different",
            command.clone(),
            Some(&stored)
        ),
        Err(Error::IntentPayloadConflict)
    );
    assert_eq!(f.owner("new", command), Err(Error::StaleController));
    let EventKind::ApprovalOpened { approval, .. } = &open.events[0].kind else {
        panic!("missing approval event")
    };
    assert_eq!(
        f.session
            .snapshot()
            .attempt
            .as_ref()
            .unwrap()
            .pending_approval
            .as_ref(),
        Some(approval)
    );
}

#[test]
fn approval_authority_is_independent_and_approval_is_consumed_once() {
    let mut f = Fixture::new();
    f.running();
    f.worker(Observation::ApprovalRequested {
        handle: "h".into(),
        request: "{}".into(),
    })
    .unwrap();
    let a = f.session.snapshot().attempt.as_ref().unwrap();
    let approval = a.pending_approval.as_ref().unwrap().id.clone();
    let decision = Decision::AllowOnce;
    let command = Command::DecideApproval {
        approval,
        attempt: a.id.clone(),
        decision,
    };
    let controller_only = Access {
        approve: false,
        ..OWNER
    };
    let approver = Access {
        approve: true,
        ..VIEWER
    };
    assert_eq!(
        f.request(
            "alice",
            controller_only,
            "approve",
            "approval",
            command.clone(),
            None
        ),
        Err(Error::NotAuthorized)
    );
    f.acquire(); // Control revision changes while the approval is waiting.
    let accepted = f
        .request(
            "approver",
            approver,
            "approve",
            "approval",
            command.clone(),
            None,
        )
        .unwrap();
    assert_eq!(
        accepted.effects,
        [Effect::DeliverDecision {
            attempt: f.attempt(),
            handle: "h".into(),
            decision
        }]
    );
    assert_eq!(accepted.events[0].actor, Actor::Client("approver".into()));
    assert_eq!(accepted.events[0].ts_ms, f.now);
    let stored = StoredOperation {
        canonical: "approval".into(),
        receipt: accepted.receipt.unwrap(),
    };
    assert!(
        !f.request(
            "approver",
            VIEWER,
            "approve",
            "approval",
            command.clone(),
            Some(&stored)
        )
        .unwrap()
        .is_new
    );
    let Command::DecideApproval {
        approval, attempt, ..
    } = command
    else {
        unreachable!()
    };
    assert_eq!(
        f.request(
            "approver",
            approver,
            "deny",
            "deny",
            Command::DecideApproval {
                approval,
                attempt,
                decision: Decision::Deny
            },
            None
        ),
        Err(Error::InvalidApproval)
    );
}

#[test]
fn a_competing_takeover_and_stale_control_revision_cannot_write() {
    let mut f = Fixture::new();
    f.acquire();
    let take = Command::Acquire {
        generation: 1,
        expected_revision: 2,
    };
    f.request("bob", OWNER, "take", "take", take.clone(), None)
        .unwrap();
    assert_eq!(
        f.request("carol", OWNER, "take", "take", take, None),
        Err(Error::StaleController)
    );
    let release = |expected_revision| Command::Release {
        generation: 2,
        expected_revision,
    };
    assert_eq!(
        f.request("bob", OWNER, "release", "release", release(1), None),
        Err(Error::RevisionConflict)
    );
    let stale = Command::Submit {
        generation: 2,
        expected_revision: 2,
        input: "hello".into(),
    };
    assert_eq!(
        f.request("bob", OWNER, "submit", "submit", stale, None),
        Err(Error::RevisionConflict)
    );
    f.request("bob", OWNER, "release", "release", release(3), None)
        .unwrap();
    assert!(f.session.snapshot().controller.is_none());
    f.acquire();
    assert_eq!(f.session.snapshot().generation, 3);
}

#[test]
fn channel_loss_fences_control_and_reconciles_without_inventing_completion() {
    let mut f = Fixture::new();
    f.running();
    let attempt = f.attempt();
    let opened = f
        .worker(Observation::ApprovalRequested {
            handle: "h".into(),
            request: "{}".into(),
        })
        .unwrap();
    let EventKind::ApprovalOpened { approval, .. } = &opened.events[0].kind else {
        panic!("missing history")
    };
    let lost = f.step(Input::ChannelLost { attempt: &attempt }).unwrap();
    assert_eq!(lost.events[0].actor, Actor::Engine);
    f.step(Input::WriterStopped {
        writer: 1,
        proven: true,
        reason: "exit observed".into(),
    })
    .unwrap();
    assert_eq!(f.session.snapshot().generation, 2);
    assert!(f.session.snapshot().controller.is_none());
    let a = f.session.snapshot().attempt.as_ref().unwrap();
    assert_eq!(a.outcome, Some(Outcome::Unknown));
    assert!(a.pending_approval.is_none());
    assert_eq!(
        f.owner(
            "old",
            Command::DecideApproval {
                approval: approval.id.clone(),
                attempt,
                decision: Decision::AllowOnce
            }
        ),
        Err(Error::InvalidApproval)
    );
    assert!(blocks_workspace(&f.session));
    f.acquire();
    assert_eq!(
        f.submit("blocked", "new turn"),
        Err(Error::RecoveryRequired)
    );
    f.owner(
        "reconcile",
        Command::Reconcile {
            generation: 3,
            reason: "no exit evidence".into(),
            writer_stopped: false,
        },
    )
    .unwrap();
    assert_eq!(
        f.session.snapshot().attempt.as_ref().unwrap().outcome,
        Some(Outcome::Interrupted {
            reason: "no exit evidence".into(),
            writer_stopped: false
        })
    );
    assert!(blocks_workspace(&f.session));
    f.worker(Observation::Finished(Terminal::Completed))
        .unwrap();
    assert!(!blocks_workspace(&f.session));
}

#[test]
fn protocol_failure_is_engine_evidence_and_cannot_be_replaced_by_a_late_finish() {
    for phase in [
        Phase::Admitted,
        Phase::Starting,
        Phase::Running,
        Phase::AwaitingApproval,
    ] {
        let mut f = Fixture::new();
        f.acquire();
        f.submit("turn", "fixture").unwrap();
        if phase != Phase::Admitted {
            f.step(Input::WriterStarted).unwrap();
            f.worker(Observation::Starting).unwrap();
        }
        if matches!(phase, Phase::Running | Phase::AwaitingApproval) {
            f.worker(Observation::Running).unwrap();
        }
        if phase == Phase::AwaitingApproval {
            f.worker(Observation::ApprovalRequested {
                handle: "private".into(),
                request: "{}".into(),
            })
            .unwrap();
        }
        let reason = "worker protocol violation: test".to_owned();
        let observed = f.worker(Observation::ProtocolFailed {
            reason: reason.clone(),
        });
        if phase == Phase::Admitted {
            assert_eq!(observed, Err(Error::InvalidState));
        } else {
            assert_eq!(observed.unwrap().events[0].actor, Actor::Engine);
            let a = f.session.snapshot().attempt.as_ref().unwrap();
            assert_eq!(a.outcome, Some(Outcome::Failed { reason }));
            assert!(a.pending_approval.is_none());
            assert_eq!(
                f.worker(Observation::Finished(Terminal::Completed)),
                Err(Error::InvalidState)
            );
        }
    }
}

#[test]
fn dispatch_failure_can_end_admitted_or_starting_without_a_worker() {
    for starting in [false, true] {
        let mut f = Fixture::new();
        f.acquire();
        f.submit("turn", "hello").unwrap();
        assert_eq!(
            f.session.snapshot().attempt.as_ref().unwrap().phase,
            Phase::Admitted
        );
        assert_eq!(f.worker(Observation::Running), Err(Error::InvalidState));
        if starting {
            f.step(Input::WriterStarted).unwrap();
            let started = f.worker(Observation::Starting).unwrap();
            assert_eq!(started.events[0].actor, Actor::Engine);
            assert_eq!(
                f.session.snapshot().attempt.as_ref().unwrap().phase,
                Phase::Starting
            );
        }
        let failure = f
            .worker(Observation::DispatchFailed {
                reason: "spawn failed".into(),
            })
            .unwrap();
        assert_eq!(failure.events[0].actor, Actor::Engine);
        assert_eq!(
            f.session.snapshot().attempt.as_ref().unwrap().outcome,
            Some(Outcome::Failed {
                reason: "spawn failed".into()
            })
        );
        if starting {
            assert!(blocks_workspace(&f.session));
            f.step(Input::WriterStopped {
                writer: 1,
                proven: true,
                reason: "no process".into(),
            })
            .unwrap();
        }
        assert!(!blocks_workspace(&f.session));
    }
}

#[test]
fn caps_refuse_new_turns_without_stranding_admitted_work() {
    let mut f = Fixture::new();
    f.limits = Limits {
        max_operations: 1,
        max_input_bytes: 2,
    };
    f.acquire();
    assert_eq!(f.submit("one", "é!"), Err(Error::LimitExceeded));
    f.submit("one", "é").unwrap();
    f.step(Input::WriterStarted).unwrap();
    f.worker(Observation::Starting).unwrap();
    f.worker(Observation::Running).unwrap();
    let transcript = f
        .worker(Observation::Transcript(
            "a payload beyond the input cap".into(),
        ))
        .unwrap();
    assert_eq!(transcript.events[0].seq, 7);
    assert_eq!(transcript.events[0].revision, 4);
    assert_eq!(transcript.events[0].actor, Actor::Worker(f.attempt()));
    assert_eq!(transcript.events[0].ts_ms, f.now);
    f.worker(Observation::Finished(Terminal::Cancelled))
        .unwrap();
    assert_eq!(f.submit("two", "ok"), Err(Error::LimitExceeded));
    assert_eq!(IntentId::new(""), Err(Error::InvalidRequest));
    assert!(IntentId::new("é".repeat(200)).is_ok());
    assert_eq!(IntentId::new("x".repeat(201)), Err(Error::LimitExceeded));
}

#[test]
fn a_job_successor_waits_for_its_writer_and_never_inherits_an_approval() {
    let mut f = Fixture::new();
    for (kind, workspace) in [(SessionKind::Bot, Some("repo")), (SessionKind::Job, None)] {
        assert_eq!(
            create_for_test(kind, workspace, None, &mut f.ids),
            Err(Error::InvalidRequest)
        );
    }
    let bot = create_for_test(SessionKind::Bot, None, None, &mut f.ids)
        .unwrap()
        .session
        .unwrap();
    assert_eq!(
        create_for_test(SessionKind::Job, Some("workspace"), Some(&bot), &mut f.ids),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        create_for_test(
            SessionKind::Job,
            Some("different"),
            Some(&f.session),
            &mut f.ids
        ),
        Err(Error::InvalidRequest)
    );
    f.running();
    let old = f.attempt();
    f.worker(Observation::ApprovalRequested {
        handle: "h".into(),
        request: "{}".into(),
    })
    .unwrap();
    let successor = |f: &mut Fixture| {
        create_for_test(
            SessionKind::Job,
            Some("workspace"),
            Some(&f.session),
            &mut f.ids,
        )
    };
    assert_eq!(successor(&mut f), Err(Error::WorkspaceBusy));
    f.step(Input::ChannelLost { attempt: &old }).unwrap();
    f.step(Input::WriterStopped {
        writer: 1,
        proven: false,
        reason: "lost".into(),
    })
    .unwrap();
    assert_eq!(successor(&mut f), Err(Error::WorkspaceBusy));
    f.acquire();
    f.owner(
        "reconcile",
        Command::Reconcile {
            generation: 3,
            reason: "exit observed".into(),
            writer_stopped: true,
        },
    )
    .unwrap();
    let created = successor(&mut f).unwrap();
    let new = created.session.unwrap();
    assert_eq!(
        new.snapshot().predecessor.as_ref(),
        Some(&f.session.snapshot().id)
    );
    assert!(new.snapshot().attempt.is_none());
    let superseded = created.predecessor_event.unwrap();
    assert_eq!(superseded.seq, f.session.snapshot().seq + 1);
    assert_eq!(superseded.revision, f.session.snapshot().revision + 1);
    apply(&mut f.session, &superseded);
    assert_eq!(
        f.session.snapshot().successor.as_ref(),
        Some(&new.snapshot().id)
    );
    assert_eq!(f.submit("next-turn", "hello"), Err(Error::InvalidState));
    assert_eq!(successor(&mut f), Err(Error::InvalidState));
    let late = f
        .step(Input::Worker {
            attempt: &old,
            observation: Observation::Finished(Terminal::Completed),
        })
        .unwrap();
    assert_eq!(late.events[0].actor, Actor::Worker(old));
}

#[test]
fn persisted_events_apply_without_readmission_or_a_clock() {
    let mut f = Fixture::new();
    f.acquire();
    let before = f.session.clone();
    let turn = f.submit("turn", "hello").unwrap();
    let events = [
        turn,
        f.step(Input::WriterStarted).unwrap(),
        f.worker(Observation::Starting).unwrap(),
        f.worker(Observation::Running).unwrap(),
        f.worker(Observation::Finished(Terminal::Completed))
            .unwrap(),
    ];
    let mut restored = Session::from(Snapshot::from(before));
    for t in events {
        for event in &t.events {
            apply(&mut restored, event);
        }
    }
    assert_eq!(restored, f.session);
}

#[test]
fn reconcile_can_confirm_a_writer_stopped_after_initial_uncertainty() {
    let mut f = Fixture::new();
    f.running();
    let reconcile = |generation, reason: &str, writer_stopped| Command::Reconcile {
        generation,
        reason: reason.into(),
        writer_stopped,
    };
    assert_eq!(
        f.owner("running", reconcile(1, "reason", true)),
        Err(Error::InvalidState)
    );
    f.step(Input::ChannelLost {
        attempt: &f.attempt(),
    })
    .unwrap();
    f.step(Input::WriterStopped {
        writer: 1,
        proven: false,
        reason: "lost".into(),
    })
    .unwrap();
    f.acquire();
    assert_eq!(
        f.owner("empty", reconcile(3, "", true)),
        Err(Error::InvalidRequest)
    );
    f.owner("uncertain", reconcile(3, "uncertain", false))
        .unwrap();
    assert_eq!(f.submit("blocked", "turn"), Err(Error::RecoveryRequired));
    let successor = |f: &mut Fixture| {
        create_for_test(
            SessionKind::Job,
            Some("workspace"),
            Some(&f.session),
            &mut f.ids,
        )
    };
    assert_eq!(successor(&mut f), Err(Error::WorkspaceBusy));
    assert_eq!(
        f.owner("still-uncertain", reconcile(3, "uncertain", false)),
        Err(Error::InvalidState)
    );
    f.owner("confirmed", reconcile(3, "exit observed", true))
        .unwrap();
    assert!(matches!(
        f.session.snapshot().attempt.as_ref().unwrap().outcome,
        Some(Outcome::Interrupted {
            writer_stopped: true,
            ..
        })
    ));
    assert_eq!(
        f.owner("already-confirmed", reconcile(3, "exit observed", true)),
        Err(Error::InvalidState)
    );
    assert!(successor(&mut f).is_ok());
    f.submit("next-turn", "turn").unwrap();
    f.worker(Observation::DispatchFailed {
        reason: "spawn failed".into(),
    })
    .unwrap();
    assert_eq!(
        f.owner("finished", reconcile(3, "finished", true)),
        Err(Error::InvalidState)
    );
}

fn create_for_test(
    kind: SessionKind,
    workspace: Option<&str>,
    predecessor: Option<&Session>,
    ids: &mut Counter,
) -> Result<Creation, Error> {
    create(
        Create {
            client: &"alice".into(),
            access: OWNER,
            intent: &IntentId::new("create").unwrap(),
            canonical: "create",
            stored: None,
            kind,
            workspace: workspace.map(str::to_owned),
            predecessor,
        },
        Context {
            ids,
            now_ms: 1000,
            limits: Limits::default(),
        },
    )
}

#[test]
fn creation_records_an_operation_and_retries_without_creating_anything() {
    let mut ids = Counter::default();
    let client = "alice".into();
    let intent = IntentId::new("create").unwrap();
    let mut req = Create {
        client: &client,
        access: OWNER,
        intent: &intent,
        canonical: "create",
        stored: None,
        kind: SessionKind::Job,
        workspace: Some("workspace".into()),
        predecessor: None,
    };
    let mut run = |req| {
        create(
            req,
            Context {
                ids: &mut ids,
                now_ms: 1000,
                limits: Limits::default(),
            },
        )
    };
    let created = run(req.clone()).unwrap();
    assert!(created.transition.is_new && created.transition.effects.is_empty());
    assert_eq!(
        created.transition.events,
        [Event {
            seq: 1,
            revision: 1,
            actor: Actor::Client(client.clone()),
            ts_ms: 1000,
            kind: EventKind::SessionCreated {
                kind: SessionKind::Job,
                workspace: Some("workspace".into()),
                predecessor: None
            }
        }]
    );
    let stored = StoredOperation {
        canonical: "create".into(),
        receipt: created.transition.receipt.unwrap(),
    };
    assert_eq!(
        &stored.receipt.session_id,
        &created.session.unwrap().snapshot().id
    );
    req.stored = Some(&stored);
    req.access = VIEWER;
    let retry = run(req.clone()).unwrap();
    assert!(retry.session.is_none() && retry.predecessor_event.is_none());
    assert!(!retry.transition.is_new && retry.transition.events.is_empty());
    assert_eq!(retry.transition.receipt, Some(stored.receipt.clone()));
    req.canonical = "other";
    assert_eq!(run(req.clone()), Err(Error::IntentPayloadConflict));
    req.access = Access::default();
    assert_eq!(run(req), Err(Error::NotAuthorized));
}

#[test]
fn acquire_and_transfer_require_the_current_revision() {
    let mut f = Fixture::new();
    assert_eq!(
        f.owner(
            "acquire-stale",
            Command::Acquire {
                generation: 0,
                expected_revision: 0
            }
        ),
        Err(Error::RevisionConflict)
    );
    f.acquire();
    assert_eq!(
        f.owner(
            "transfer-stale",
            Command::Transfer {
                generation: 1,
                expected_revision: 1,
                to: "bob".into()
            }
        ),
        Err(Error::RevisionConflict)
    );
}
