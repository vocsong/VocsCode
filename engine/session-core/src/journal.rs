//! Local SQLite admission journal for one pilot Session.
//!
//! The integration owns path/ACL validation, authenticated admission and worker
//! identity. Use a private local database. SQLite locking coordinates cooperating
//! engine processes, not hostile programs that can replace or edit the database.

use crate::*;
use rusqlite::{Connection, ErrorCode, TransactionBehavior};
use std::path::Path;
use std::time::Duration;

const MAX_RECORDS: i64 = 8192;
const MAX_PAYLOAD: usize = 256;
const APP_ID: i32 = 0x564f4353; // VOCS
const SCHEMA: i32 = 1;

#[derive(Debug)]
pub enum JournalError {
    Database(rusqlite::Error),
    InUse,
    Corrupt,
    UnsupportedSchema,
    Full,
    WriteUncertain,
    Session(Error),
}

impl From<rusqlite::Error> for JournalError {
    fn from(value: rusqlite::Error) -> Self {
        match value.sqlite_error_code() {
            Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => Self::InUse,
            Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => Self::Corrupt,
            _ => Self::Database(value),
        }
    }
}

impl From<Error> for JournalError {
    fn from(value: Error) -> Self {
        Self::Session(value)
    }
}

#[derive(Debug)]
enum Record {
    Submit { client: u64, request: Request },
    Started(u64),
    Approval(u64),
    Finished(u64, Outcome),
    Lost,
}

/// An exclusively owned SQLite connection and the corresponding reducer snapshot.
/// A recorded transition never launches or reconnects a worker on replay.
pub struct Journal {
    conn: Connection,
    session: Session,
    records: i64,
    poisoned: bool,
}

impl Journal {
    /// Open the engine's private local database. An existing nonterminal attempt
    /// is fenced in the same opening transaction. The caller must supply a path
    /// inside an already validated, owner-only profile directory.
    pub fn open(path: &Path, kind: SessionKind) -> Result<Self, JournalError> {
        let mut conn = Connection::open(path)?;
        conn.busy_timeout(Duration::ZERO)?;
        conn.pragma_update(None, "trusted_schema", "OFF")?;
        conn.pragma_update(None, "locking_mode", "EXCLUSIVE")?;
        conn.pragma_update(None, "synchronous", "FULL")?;
        // Use the rollback journal: all reads are mediated by the exclusive
        // engine, and there is no need for WAL's concurrent readers in this pilot.
        let mode: String = conn.pragma_query_value(None, "journal_mode", |row| row.get(0))?;
        if !mode.eq_ignore_ascii_case("delete") {
            return Err(JournalError::UnsupportedSchema);
        }

        let tx = conn.transaction_with_behavior(TransactionBehavior::Exclusive)?;
        let application: i32 = tx.pragma_query_value(None, "application_id", |row| row.get(0))?;
        let version: i32 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
        let label = match kind {
            SessionKind::Bot => "bot",
            SessionKind::Job => "job",
        };
        if application == 0 && version == 0 {
            let objects: i64 =
                tx.query_row("SELECT COUNT(*) FROM sqlite_schema", [], |row| row.get(0))?;
            if objects != 0 {
                return Err(JournalError::UnsupportedSchema);
            }
            tx.execute_batch(
                "CREATE TABLE session_meta(id INTEGER PRIMARY KEY CHECK(id = 1), kind TEXT NOT NULL CHECK(kind IN ('bot', 'job'))) STRICT;
                 CREATE TABLE session_records(seq INTEGER PRIMARY KEY CHECK(seq > 0),
                   payload TEXT NOT NULL CHECK(length(CAST(payload AS BLOB)) BETWEEN 1 AND 256)) STRICT;",
            )?;
            tx.execute("INSERT INTO session_meta VALUES (1, ?1)", [label])?;
            tx.pragma_update(None, "application_id", APP_ID)?;
            tx.pragma_update(None, "user_version", SCHEMA)?;
        } else if application != APP_ID || version != SCHEMA {
            return Err(JournalError::UnsupportedSchema);
        }
        let stored: String =
            tx.query_row("SELECT kind FROM session_meta WHERE id = 1", [], |row| {
                row.get(0)
            })?;
        if stored != label {
            return Err(JournalError::Corrupt);
        }

        let mut session = Session::new(kind);
        let mut records = 0;
        {
            let mut stmt =
                tx.prepare("SELECT seq, payload FROM session_records ORDER BY seq LIMIT ?1")?;
            let mut rows = stmt.query([MAX_RECORDS + 1])?;
            while let Some(row) = rows.next()? {
                records += 1;
                if records > MAX_RECORDS {
                    return Err(JournalError::Full);
                }
                let seq: i64 = row.get(0)?;
                let payload: String = row.get(1)?;
                if seq != records || payload.len() > MAX_PAYLOAD {
                    return Err(JournalError::Corrupt);
                }
                apply_record(&mut session, &decode(&payload)?)
                    .map_err(|_| JournalError::Corrupt)?;
            }
        }
        let before = session.revision();
        session.worker_channel_lost();
        if session.revision() != before {
            if records >= MAX_RECORDS {
                return Err(JournalError::Full);
            }
            records += 1;
            tx.execute("INSERT INTO session_records VALUES (?1, 'L')", [records])?;
        }
        tx.commit()?;
        Ok(Self {
            conn,
            session,
            records,
            poisoned: false,
        })
    }

    /// Historical read; after a failed write the snapshot may be stale.
    pub fn session(&self) -> &Session {
        &self.session
    }

    pub fn submit(
        &mut self,
        client: u64,
        access: Access,
        request: Request,
    ) -> Result<Admission, JournalError> {
        self.check_health()?;
        let mut next = self.session.clone();
        let admission = next.submit(client, access, request.clone())?;
        if admission.is_new {
            self.commit(next, Record::Submit { client, request })?;
        }
        // A caller may dispatch only after a successfully committed new admission.
        Ok(admission)
    }

    pub fn worker_started(&mut self, attempt: u64) -> Result<(), JournalError> {
        self.apply_worker(Record::Started(attempt))
    }

    pub fn worker_approval(&mut self, attempt: u64) -> Result<u64, JournalError> {
        self.apply_worker(Record::Approval(attempt))?;
        self.session.pending_approval().ok_or(JournalError::Corrupt)
    }

    pub fn worker_finished(&mut self, attempt: u64, outcome: Outcome) -> Result<(), JournalError> {
        self.apply_worker(Record::Finished(attempt, outcome))
    }

    fn apply_worker(&mut self, record: Record) -> Result<(), JournalError> {
        self.check_health()?;
        let mut next = self.session.clone();
        apply_record(&mut next, &record)?;
        self.commit(next, record)
    }

    fn check_health(&self) -> Result<(), JournalError> {
        if self.poisoned {
            return Err(JournalError::WriteUncertain);
        }
        Ok(())
    }

    fn commit(&mut self, next: Session, record: Record) -> Result<(), JournalError> {
        let seq = self.records + 1;
        // Keep one row available for the recovery fence if a worker is lost.
        if seq >= MAX_RECORDS {
            return Err(JournalError::Full);
        }
        let payload = encode(&record);
        let write = (|| -> rusqlite::Result<()> {
            let tx = self
                .conn
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute(
                "INSERT INTO session_records VALUES (?1, ?2)",
                rusqlite::params![seq, payload],
            )?;
            tx.commit()
        })();
        if let Err(error) = write {
            self.poisoned = true; // Never infer that a failed commit left no admitted record.
            return Err(error.into());
        }
        self.records = seq;
        self.session = next;
        Ok(())
    }
}

fn apply_record(session: &mut Session, record: &Record) -> Result<(), Error> {
    match record {
        Record::Submit { client, request } => {
            // Durable records represent previously authorized admissions. Never use
            // this path on an incoming client request.
            let previous_admission = Access {
                view: true,
                control: true,
                approve: true,
            };
            if !session
                .submit(*client, previous_admission, request.clone())?
                .is_new
            {
                return Err(Error::IntentConflict);
            }
        }
        Record::Started(attempt) => session.worker_started(*attempt)?,
        Record::Approval(attempt) => {
            session.worker_approval(*attempt)?;
        }
        Record::Finished(attempt, outcome) => session.worker_finished(*attempt, *outcome)?,
        Record::Lost => {
            let rev = session.revision();
            session.worker_channel_lost();
            if session.revision() == rev {
                return Err(Error::InvalidState);
            }
        }
    }
    Ok(())
}

fn encode(record: &Record) -> String {
    match record {
        Record::Submit { client, request } => {
            let op = match request.command {
                Command::TakeControl => "C".to_owned(),
                Command::Start => "S".to_owned(),
                Command::Stop => "T".to_owned(),
                Command::Decide {
                    approval_id,
                    decision,
                } => {
                    format!(
                        "D {approval_id} {}",
                        if decision == Decision::Allow {
                            "Y"
                        } else {
                            "N"
                        }
                    )
                }
            };
            format!(
                "Q {client} {} {} {} {} {op}",
                request.version,
                request.intent,
                request.expected_generation,
                request.expected_revision
            )
        }
        Record::Started(attempt) => format!("W {attempt}"),
        Record::Approval(attempt) => format!("A {attempt}"),
        Record::Finished(attempt, outcome) => {
            let o = match outcome {
                Outcome::Completed => "C",
                Outcome::Failed => "F",
                Outcome::Cancelled => "X",
            };
            format!("F {attempt} {o}")
        }
        Record::Lost => "L".to_owned(),
    }
}

fn decode(body: &str) -> Result<Record, JournalError> {
    fn number<T: std::str::FromStr>(s: &str) -> Result<T, JournalError> {
        s.parse().map_err(|_| JournalError::Corrupt)
    }
    let tokens: Vec<_> = body.split(' ').collect();
    match tokens.as_slice() {
        ["Q", client, version, intent, generation, revision, op @ ..] => {
            let command = match op {
                ["C"] => Command::TakeControl,
                ["S"] => Command::Start,
                ["T"] => Command::Stop,
                ["D", id, value] => Command::Decide {
                    approval_id: number(id)?,
                    decision: match *value {
                        "Y" => Decision::Allow,
                        "N" => Decision::Deny,
                        _ => return Err(JournalError::Corrupt),
                    },
                },
                _ => return Err(JournalError::Corrupt),
            };
            Ok(Record::Submit {
                client: number(client)?,
                request: Request {
                    version: number(version)?,
                    intent: number(intent)?,
                    expected_generation: number(generation)?,
                    expected_revision: number(revision)?,
                    command,
                },
            })
        }
        ["W", id] => Ok(Record::Started(number(id)?)),
        ["A", id] => Ok(Record::Approval(number(id)?)),
        ["F", id, result] => {
            let outcome = match *result {
                "C" => Outcome::Completed,
                "F" => Outcome::Failed,
                "X" => Outcome::Cancelled,
                _ => return Err(JournalError::Corrupt),
            };
            Ok(Record::Finished(number(id)?, outcome))
        }
        ["L"] => Ok(Record::Lost),
        _ => Err(JournalError::Corrupt),
    }
}
