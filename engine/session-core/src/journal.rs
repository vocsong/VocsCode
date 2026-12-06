//! Dependency-free, bounded, local journal for one pilot Session.
//!
//! The engine owns path/ACL validation, authenticated admission, and worker identity.
//! Supply a private local regular file opened read/write (not append-only). Never use
//! an untrusted journal, shared filesystem, or a file another program can replace.
//! The checksum detects accidental corruption; it is not authentication.

use crate::*;
use std::fs::{File, TryLockError};
use std::io::{self, Read, Seek, Write};

const LIMIT: usize = 1024 * 1024;

#[derive(Debug)]
pub enum JournalError {
    Io(io::Error),
    InUse,
    Corrupt,
    Full,
    WriteUncertain,
    Session(Error),
}

impl From<io::Error> for JournalError {
    fn from(value: io::Error) -> Self {
        Self::Io(value)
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

/// A single writer and a reducer snapshot. Does not launch or reconnect a worker.
pub struct Journal {
    file: File,
    session: Session,
    bytes: usize,
    poisoned: bool,
}

impl Journal {
    /// Open existing state or initialize an empty file. An old nonterminal
    /// attempt is fenced immediately; reopening never requests a redispatch.
    ///
    /// For power-loss guarantees the integration must also arrange durable
    /// creation of the parent directory and qualify its filesystem.
    pub fn open(mut file: File, kind: SessionKind) -> Result<Self, JournalError> {
        if !file.metadata()?.is_file() {
            return Err(JournalError::Corrupt);
        }
        match file.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Err(JournalError::InUse),
            Err(TryLockError::Error(error)) => return Err(JournalError::Io(error)),
        }
        file.rewind()?;
        let mut input = Vec::new();
        (&mut file).take(LIMIT as u64 + 1).read_to_end(&mut input)?;
        if input.len() > LIMIT {
            return Err(JournalError::Full);
        }
        let mut session = Session::new(kind);
        let header = match kind {
            SessionKind::Bot => "vocs-journal-v1 B",
            SessionKind::Job => "vocs-journal-v1 J",
        };
        if input.is_empty() {
            let line = frame(header);
            file.write_all(line.as_bytes())?;
            file.sync_all()?;
            input.extend_from_slice(line.as_bytes());
        } else {
            let content = std::str::from_utf8(&input).map_err(|_| JournalError::Corrupt)?;
            if !content.ends_with('\n') {
                return Err(JournalError::Corrupt); // No silent repair of potentially admitted writes.
            }
            let mut lines = content.lines();
            if unframe(lines.next().ok_or(JournalError::Corrupt)?)? != header {
                return Err(JournalError::Corrupt);
            }
            for line in lines {
                let rec = decode(unframe(line)?)?;
                apply_record(&mut session, &rec).map_err(|_| JournalError::Corrupt)?;
            }
        }
        let mut journal = Self {
            file,
            session,
            bytes: input.len(),
            poisoned: false,
        };
        // Preserve room for this recovery fence even if a caller filled the journal.
        let mut recovered = journal.session.clone();
        recovered.worker_channel_lost();
        if recovered.revision() != journal.session.revision() {
            journal.commit(recovered, Record::Lost, true)?;
        }
        Ok(journal)
    }

    /// Historical read; after a failed write this snapshot may be stale.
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
            self.commit(next, Record::Submit { client, request }, false)?;
        }
        // Caller may dispatch only on a successfully persisted, new admission.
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
        self.commit(next, record, false)
    }

    fn check_health(&self) -> Result<(), JournalError> {
        if self.poisoned {
            return Err(JournalError::WriteUncertain);
        }
        Ok(())
    }

    fn commit(
        &mut self,
        next: Session,
        record: Record,
        recovery: bool,
    ) -> Result<(), JournalError> {
        let line = frame(&encode(&record));
        let reserve = if recovery { 0 } else { frame("L").len() };
        if self.bytes + line.len() + reserve > LIMIT {
            return Err(JournalError::Full);
        }
        let result = self
            .file
            .seek(io::SeekFrom::End(0))
            .and_then(|_| self.file.write_all(line.as_bytes()))
            .and_then(|_| self.file.sync_all());
        if let Err(error) = result {
            self.poisoned = true; // A failed sync does not prove the record is absent.
            return Err(JournalError::Io(error));
        }
        self.bytes += line.len();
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

fn checksum(s: &str) -> u32 {
    // FNV-1a for accidental alteration detection only.
    s.bytes().fold(0x811c9dc5u32, |sum, byte| {
        (sum ^ u32::from(byte)).wrapping_mul(0x01000193)
    })
}

fn frame(body: &str) -> String {
    format!("{body}|{:08x}\n", checksum(body))
}

fn unframe(line: &str) -> Result<&str, JournalError> {
    let (body, check) = line.split_once('|').ok_or(JournalError::Corrupt)?;
    if check.len() == 8 && u32::from_str_radix(check, 16) == Ok(checksum(body)) {
        Ok(body)
    } else {
        Err(JournalError::Corrupt)
    }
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

impl Drop for Journal {
    fn drop(&mut self) {
        // Explicit unlock avoids a transient inherited descriptor holding the
        // lock across another thread's spawn. Closing is the fallback.
        let _ = self.file.unlock();
    }
}
