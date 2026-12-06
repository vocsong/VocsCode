use vocs_session_core::*;

const CONTROLLER: Access = Access {
    view: true,
    control: true,
    approve: false,
};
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
const APPROVER: Access = Access {
    view: true,
    control: false,
    approve: true,
};

fn req(s: &Session, intent: u64, command: Command) -> Request {
    Request {
        version: PROTOCOL_VERSION,
        intent,
        expected_generation: s.generation(),
        expected_revision: s.revision(),
        command,
    }
}

fn start(s: &mut Session, client: u64, intent: u64) {
    let r = req(s, intent, Command::Start);
    assert!(s.submit(client, CONTROLLER, r).unwrap().is_new);
}

fn with_controller() -> Session {
    let mut s = Session::new(SessionKind::Job);
    let take = req(&s, 1, Command::TakeControl);
    s.submit(10, CONTROLLER, take).unwrap();
    s
}

#[test]
fn lost_response_then_handoff_allows_receipt_read_not_a_second_write() {
    let mut s = with_controller();
    let initial = req(&s, 2, Command::Start);
    let first = s.submit(10, CONTROLLER, initial.clone()).unwrap();
    s.worker_started(1).unwrap();
    let id = s.worker_approval(1).unwrap();
    let take = req(&s, 1, Command::TakeControl);
    s.submit(20, CONTROLLER, take).unwrap();

    let retry = s.submit(10, VIEWER, initial.clone()).unwrap();
    assert!(!retry.is_new);
    assert_eq!(retry.receipt, first.receipt);
    assert_eq!(
        s.submit(10, Access::default(), initial.clone()),
        Err(Error::Unauthorized)
    );
    let mut conflict = initial;
    conflict.command = Command::Stop;
    assert_eq!(
        s.submit(10, CONTROLLER, conflict),
        Err(Error::IntentConflict)
    );

    let mut stale = req(&s, 3, Command::Stop);
    stale.expected_generation = first.receipt.generation;
    assert_eq!(s.submit(10, CONTROLLER, stale), Err(Error::StaleController));
    assert_eq!(s.pending_approval(), Some(id));
    assert_eq!(s.state(), State::AwaitingApproval);
    assert_eq!(
        s.events_after(VIEWER, 0)
            .unwrap()
            .iter()
            .filter(|e| matches!(e.event, Event::TurnAdmitted { .. }))
            .count(),
        1
    );
}

#[test]
fn controller_is_not_an_approver_and_decision_is_consumed_once() {
    let mut s = with_controller();
    start(&mut s, 10, 2);
    s.worker_started(1).unwrap();
    let approval_id = s.worker_approval(1).unwrap();

    let approve = req(
        &s,
        3,
        Command::Decide {
            approval_id,
            decision: Decision::Allow,
        },
    );
    assert_eq!(
        s.submit(10, CONTROLLER, approve.clone()),
        Err(Error::Unauthorized)
    );
    let accepted = s.submit(99, APPROVER, approve.clone()).unwrap();
    let retry = s.submit(99, APPROVER, approve).unwrap();
    assert_eq!(accepted.receipt, retry.receipt);
    assert!(!retry.is_new);
    assert_eq!(s.pending_approval(), None);
    let repeat = req(
        &s,
        4,
        Command::Decide {
            approval_id,
            decision: Decision::Deny,
        },
    );
    assert_eq!(s.submit(99, APPROVER, repeat), Err(Error::InvalidApproval));
}

#[test]
fn recovery_preserves_history_but_blocks_replay_and_old_approval() {
    let mut s = with_controller();
    start(&mut s, 10, 2);
    s.worker_started(1).unwrap();
    let approval_id = s.worker_approval(1).unwrap();
    s.worker_channel_lost();
    assert_eq!(s.state(), State::Unknown);
    assert!(s.pending_approval().is_none());
    assert!(s.events_after(VIEWER, 0).unwrap().iter().any(
        |e| matches!(e.event, Event::ApprovalRequested { approval_id: id, .. } if id == approval_id)
    ));
    let take = req(&s, 3, Command::TakeControl);
    s.submit(10, OWNER, take).unwrap();
    let old = req(
        &s,
        4,
        Command::Decide {
            approval_id,
            decision: Decision::Allow,
        },
    );
    assert_eq!(s.submit(10, OWNER, old), Err(Error::InvalidApproval));
    let launch = req(&s, 5, Command::Start);
    assert_eq!(s.submit(10, OWNER, launch), Err(Error::InvalidState));

    s.worker_finished(1, Outcome::Cancelled).unwrap();
    start(&mut s, 10, 6);
    assert_eq!(s.worker_started(1), Err(Error::StaleAttempt));
    s.worker_started(2).unwrap();
}

#[test]
fn stop_is_not_exit_and_observed_completion_can_win() {
    let mut s = with_controller();
    start(&mut s, 10, 2);
    s.worker_started(1).unwrap();
    let revision = s.revision();
    let r = req(&s, 3, Command::Stop);
    s.submit(10, CONTROLLER, r).unwrap();
    assert_eq!(s.state(), State::StopRequested);
    let r = req(&s, 4, Command::Start);
    assert_eq!(s.submit(10, CONTROLLER, r), Err(Error::InvalidState));
    s.worker_finished(1, Outcome::Completed).unwrap();
    let suffix = s.events_after(VIEWER, revision).unwrap();
    assert_eq!(suffix.len(), 2);
    assert_eq!(suffix[0].revision, revision + 1);
    assert_eq!(s.state(), State::Completed);
    assert_eq!(
        s.events_after(VIEWER, s.revision() + 1),
        Err(Error::RevisionConflict)
    );
    assert_eq!(
        s.events_after(Access::default(), 0),
        Err(Error::Unauthorized)
    );
}

#[test]
fn two_uncoordinated_takeovers_cannot_both_acquire_the_same_generation() {
    let mut s = with_controller();
    let a = req(&s, 2, Command::TakeControl);
    let b = req(&s, 3, Command::TakeControl);
    s.submit(20, CONTROLLER, a).unwrap();
    assert_eq!(s.submit(30, CONTROLLER, b), Err(Error::StaleController));
    let current = req(&s, 4, Command::Start);
    assert_eq!(
        s.submit(30, CONTROLLER, current),
        Err(Error::StaleController)
    );
}
