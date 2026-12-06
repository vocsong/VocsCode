use std::fs;
use std::path::{Path, PathBuf};
use std::process::{self, Command as Process};
use std::sync::atomic::{AtomicU64, Ordering};
use vocs_session_core::journal::{Journal, JournalError};
use vocs_session_core::*;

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
const CHILD_PATH: &str = "VOCS_TEST_JOURNAL_CHILD_PATH";
static NEXT: AtomicU64 = AtomicU64::new(0);

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "vocs-journal-{}-{}",
            process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn file(&self) -> PathBuf {
        self.0.join("test.sqlite3")
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn open(path: &Path) -> Journal {
    Journal::open(path, SessionKind::Job).unwrap()
}
fn request(j: &Journal, intent: u64, command: Command) -> Request {
    Request {
        version: PROTOCOL_VERSION,
        intent,
        expected_generation: j.session().generation(),
        expected_revision: j.session().revision(),
        command,
    }
}
fn begin(j: &mut Journal) -> Request {
    j.submit(10, OWNER, request(j, 1, Command::TakeControl))
        .unwrap();
    let start = request(j, 2, Command::Start);
    assert!(j.submit(10, OWNER, start.clone()).unwrap().is_new);
    start
}

#[test]
fn lost_response_across_process_exit_recovers_receipt_without_redispatch() {
    if let Some(path) = std::env::var_os(CHILD_PATH) {
        let mut j = open(Path::new(&path));
        begin(&mut j);
        // Simulates a process disappearing before it can return the receipt or
        // send a worker acknowledgement. Rust destructors are not run.
        process::exit(0);
    }
    let dir = Scratch::new();
    let status = Process::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "lost_response_across_process_exit_recovers_receipt_without_redispatch",
        ])
        .env(CHILD_PATH, dir.file())
        .status()
        .unwrap();
    assert!(status.success());

    let mut j = open(&dir.file());
    assert_eq!(j.session().state(), State::Unknown);
    let start = Request {
        version: PROTOCOL_VERSION,
        intent: 2,
        expected_generation: 1,
        expected_revision: 1,
        command: Command::Start,
    };
    let retry = j.submit(10, VIEWER, start).unwrap();
    assert!(!retry.is_new);
    assert_eq!(retry.receipt.revision, 2);
    let take = request(&j, 3, Command::TakeControl);
    j.submit(10, OWNER, take).unwrap();
    let fresh = request(&j, 4, Command::Start);
    assert!(matches!(
        j.submit(10, OWNER, fresh),
        Err(JournalError::Session(Error::InvalidState))
    ));
    let events = j.session().events_after(VIEWER, 0).unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e.event, Event::TurnAdmitted { .. }))
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e.event, Event::WorkerStarted { .. }))
            .count(),
        0
    );
}

#[test]
fn reopening_fences_a_dead_approval_once_and_preserves_history() {
    let dir = Scratch::new();
    let mut j = open(&dir.file());
    begin(&mut j);
    j.worker_started(1).unwrap();
    let approval_id = j.worker_approval(1).unwrap();
    drop(j);

    let mut j = open(&dir.file());
    assert_eq!(j.session().pending_approval(), None);
    let stale = request(
        &j,
        10,
        Command::Decide {
            approval_id,
            decision: Decision::Allow,
        },
    );
    assert!(matches!(
        j.submit(10, OWNER, stale),
        Err(JournalError::Session(Error::InvalidApproval))
    ));
    let rev = j.session().revision();
    drop(j);

    let j = open(&dir.file());
    assert_eq!(j.session().revision(), rev);
    let events = j.session().events_after(VIEWER, 0).unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e.event, Event::ApprovalRequested { .. }))
            .count(),
        1
    );
    assert_eq!(
        events
            .iter()
            .filter(|e| matches!(e.event, Event::RecoveryRequired { .. }))
            .count(),
        1
    );
}

#[test]
fn completed_attempt_and_receipt_survive_without_recovery_fence() {
    let dir = Scratch::new();
    let mut j = open(&dir.file());
    let initial = begin(&mut j);
    j.worker_started(1).unwrap();
    j.worker_finished(1, Outcome::Completed).unwrap();
    let rev = j.session().revision();
    drop(j);

    let mut j = open(&dir.file());
    assert_eq!(j.session().state(), State::Completed);
    assert_eq!(j.session().revision(), rev);
    let old = j.submit(10, VIEWER, initial).unwrap();
    assert!(!old.is_new);
    assert_eq!(old.receipt.revision, 2);
}

#[test]
fn exclusive_writer_does_not_allow_second_open() {
    let dir = Scratch::new();
    let held = open(&dir.file());
    assert!(matches!(
        Journal::open(&dir.file(), SessionKind::Job),
        Err(JournalError::InUse)
    ));
    drop(held);
    assert_eq!(open(&dir.file()).session().state(), State::Idle);
}

#[test]
fn sqlite_rollback_cannot_become_an_admitted_operation() {
    let dir = Scratch::new();
    let path = dir.file();
    let j = open(&path);
    drop(j);

    let mut conn = rusqlite::Connection::open(&path).unwrap();
    let tx = conn.transaction().unwrap();
    tx.execute("INSERT INTO session_records VALUES (1, 'L')", [])
        .unwrap();
    tx.rollback().unwrap();
    drop(conn);
    let j = open(&path);
    assert_eq!(j.session().state(), State::Idle);
    assert_eq!(j.session().revision(), 0);
}

#[test]
fn non_sqlite_file_and_foreign_database_are_not_changed() {
    let dir = Scratch::new();
    let path = dir.file();
    let old_journal = b"vocs-journal-v1 J|some-old-bytes";
    fs::write(&path, old_journal).unwrap();
    assert!(matches!(
        Journal::open(&path, SessionKind::Job),
        Err(JournalError::Corrupt)
    ));
    assert_eq!(fs::read(&path).unwrap(), old_journal);

    let foreign = dir.0.join("foreign.sqlite3");
    let conn = rusqlite::Connection::open(&foreign).unwrap();
    conn.execute("CREATE TABLE unrelated (x TEXT)", []).unwrap();
    drop(conn);
    let snapshot = fs::read(&foreign).unwrap();
    assert!(matches!(
        Journal::open(&foreign, SessionKind::Job),
        Err(JournalError::UnsupportedSchema)
    ));
    assert_eq!(fs::read(&foreign).unwrap(), snapshot);
}

#[test]
fn malformed_sqlite_history_is_refused() {
    let dir = Scratch::new();
    let path = dir.file();
    drop(open(&path));
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute("INSERT INTO session_records VALUES (2, 'W 1')", [])
        .unwrap();
    drop(conn);
    assert!(matches!(
        Journal::open(&path, SessionKind::Job),
        Err(JournalError::Corrupt)
    ));
}
