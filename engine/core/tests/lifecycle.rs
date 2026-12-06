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
        let session =
            Session::create(SessionKind::Job, Some("workspace".into()), None, &mut ids).unwrap();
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
        self.worker(Observation::Starting).unwrap();
        self.worker(Observation::Running).unwrap();
    }
}

#[test]
fn stop_survives_a_worker_approval_arriving_first() {
    let mut f = Fixture::new();
    f.running();
    let stop = Command::Stop { generation: 1 };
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
    f.worker(Observation::Finished(Terminal::Completed))
        .unwrap();
    let repeat = f.owner("other-stop", stop).unwrap();
    assert_eq!(first.receipt, repeat.receipt);
    assert!(!repeat.is_new && repeat.events.is_empty() && repeat.effects.is_empty());
    let attempt = f.session.snapshot().attempt.as_ref().unwrap();
    assert!(attempt.stop_requested.is_some());
    assert_eq!(attempt.outcome, Some(Outcome::Completed));
}

#[test]
fn lost_reply_after_handoff_is_readable_but_does_not_dispatch() {
    let mut f = Fixture::new();
    f.acquire();
    let command = Command::Submit {
        generation: 1,
        expected_revision: 1,
        input: "hello".into(),
    };
    let admitted = f
        .request("alice", OWNER, "submit", "same", command.clone(), None)
        .unwrap();
    let attempt = f.attempt();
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
        expected_revision: 3,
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
        expected_revision: 1,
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
        expected_revision: 1,
        input: "hello".into(),
    };
    assert_eq!(
        f.request("bob", OWNER, "submit", "submit", stale, None),
        Err(Error::RevisionConflict)
    );
    f.request("bob", OWNER, "release", "release", release(2), None)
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
            f.worker(Observation::Starting).unwrap();
            assert_eq!(
                f.session.snapshot().attempt.as_ref().unwrap().phase,
                Phase::Starting
            );
        }
        f.worker(Observation::DispatchFailed {
            reason: "spawn failed".into(),
        })
        .unwrap();
        assert_eq!(
            f.session.snapshot().attempt.as_ref().unwrap().outcome,
            Some(Outcome::Failed {
                reason: "spawn failed".into()
            })
        );
        assert!(!blocks_workspace(&f.session));
    }
}

#[test]
fn caps_refuse_new_turns_without_stranding_admitted_work() {
    let mut f = Fixture::new();
    f.limits = Limits {
        max_operations: 1,
        max_input_bytes: 2,
        max_intent_chars: 3,
    };
    f.acquire();
    assert_eq!(f.submit("one", "é!"), Err(Error::LimitExceeded));
    assert_eq!(f.submit("long", "é"), Err(Error::LimitExceeded));
    f.submit("one", "é").unwrap();
    f.worker(Observation::Starting).unwrap();
    f.worker(Observation::Running).unwrap();
    let transcript = f
        .worker(Observation::Transcript(
            "a payload beyond the input cap".into(),
        ))
        .unwrap();
    assert_eq!(transcript.events[0].seq, 5);
    assert_eq!(transcript.events[0].revision, 2);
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
    assert_eq!(
        Session::create(SessionKind::Bot, Some("repo".into()), None, &mut f.ids),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        Session::create(SessionKind::Job, None, None, &mut f.ids),
        Err(Error::InvalidRequest)
    );
    assert!(Session::create(SessionKind::Bot, None, None, &mut f.ids).is_ok());
    f.running();
    let old = f.attempt();
    f.worker(Observation::ApprovalRequested {
        handle: "h".into(),
        request: "{}".into(),
    })
    .unwrap();
    let successor = |f: &mut Fixture| {
        Session::create(
            SessionKind::Job,
            Some("workspace".into()),
            Some(&f.session),
            &mut f.ids,
        )
    };
    assert_eq!(successor(&mut f), Err(Error::WorkspaceBusy));
    f.step(Input::ChannelLost { attempt: &old }).unwrap();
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
    let new = successor(&mut f).unwrap();
    assert_eq!(
        new.snapshot().predecessor.as_ref(),
        Some(&f.session.snapshot().id)
    );
    assert!(new.snapshot().attempt.is_none());
    f.submit("next-turn", "hello").unwrap();
    let current = f.attempt();
    assert_eq!(
        f.step(Input::Worker {
            attempt: &old,
            observation: Observation::Starting
        }),
        Err(Error::StaleAttempt)
    );
    let late = f
        .step(Input::Worker {
            attempt: &old,
            observation: Observation::Finished(Terminal::Completed),
        })
        .unwrap();
    assert_eq!(late.events[0].actor, Actor::Worker(old));
    assert_eq!(f.attempt(), current);
    assert_eq!(f.session.snapshot().attempt.as_ref().unwrap().outcome, None);
}

#[test]
fn persisted_events_apply_without_readmission_or_a_clock() {
    let mut f = Fixture::new();
    f.acquire();
    let before = f.session.clone();
    let turn = f.submit("turn", "hello").unwrap();
    let events = [
        turn,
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
