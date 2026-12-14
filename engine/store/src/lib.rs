//! Private SQLite profile store. Client methods authenticate scoped grants; worker and grant
//! administration methods are for the trusted engine only.

mod chat;
mod facts;
pub use chat::ChatRoute;
mod schema;

use std::{fs::OpenOptions, io, path::Path, time::Duration};

use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
};
use vocs_engine_core::{
    self as core, Access, AttemptId, ClientId, Command, Ids, Input, IntentId, Limits, Observation,
    OperationId, Receipt, SessionId, SessionKind, Snapshot, StoredOperation, Transition,
};
use vocs_engine_protocol::MAX_LINE_BYTES;

#[derive(Debug)]
pub enum Error {
    InUse,
    MalformedDatabase,
    ForeignDatabase,
    UnknownSchema,
    NewerSchema(i64),
    WriteUncertain,
    CorruptFacts,
    CursorAhead { high_water: u64 },
    EventDoesNotFit,
    InvalidLimit { name: &'static str, maximum: u64 },
    Core(core::Error),
    Io(io::Error),
    Sql(rusqlite::Error),
}

impl From<rusqlite::Error> for Error {
    fn from(value: rusqlite::Error) -> Self {
        use rusqlite::ErrorCode::*;
        match value.sqlite_error_code() {
            Some(DatabaseBusy | DatabaseLocked) => Self::InUse,
            Some(NotADatabase | DatabaseCorrupt) => Self::MalformedDatabase,
            _ => Self::Sql(value),
        }
    }
}
impl From<core::Error> for Error {
    fn from(value: core::Error) -> Self {
        Self::Core(value)
    }
}
impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // SQL diagnostics may include values; never put them in a client-facing message.
        match self {
            Self::Sql(_) => f.write_str("SQLite store error"),
            Self::Io(_) => f.write_str("Store filesystem error"),
            err => write!(f, "{err:?}"),
        }
    }
}
impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;

pub trait Clock {
    fn now_ms(&mut self) -> u64;
}
impl<F: FnMut() -> u64> Clock for F {
    fn now_ms(&mut self) -> u64 {
        self()
    }
}

pub struct Store {
    db: Connection,
    chat: Option<ChatRoute>,
    // Drop after SQLite releases its file locks.
    #[cfg(unix)]
    _header_guard: schema::HeaderGuard,
    limits: Limits,
    poisoned: bool,
    #[cfg(test)]
    fault: Option<Fault>,
}

#[derive(Clone, Copy)]
pub struct Credentials<'a> {
    pub client: &'a ClientId,
    pub token: &'a str,
}

/// Creation scopes do not confer any access to existing Sessions.
#[derive(Clone, Copy)]
pub enum Scope<'a> {
    BotCreate,
    WorkspaceCreate(&'a str),
    Session(&'a SessionId),
}
impl<'a> Scope<'a> {
    fn key(self) -> (&'static str, &'a str) {
        match self {
            Self::BotCreate => ("bot_create", ""),
            Self::WorkspaceCreate(path) => ("workspace_create", path),
            Self::Session(id) => ("session", id.as_str()),
        }
    }
}

#[derive(Clone, Copy)]
pub struct Intent<'a> {
    pub credentials: Credentials<'a>,
    pub id: &'a IntentId,
    /// The trusted caller builds this from the same validated protocol request as the command.
    pub canonical: &'a str,
}

pub struct NewSession<'a> {
    pub kind: SessionKind,
    /// The caller validates filesystem identity and supplies the canonical workspace key.
    pub workspace: Option<String>,
    pub predecessor: Option<&'a SessionId>,
}

pub struct EventPage {
    pub events: Vec<vocs_engine_protocol::EventLine>,
    pub high_water: u64,
}

pub const MAX_PAGE_EVENTS: usize = 256;
// Bound the number of historical attempts that can still be awaiting late evidence.
const MAX_TURNS: u64 = 65_536;
const MAX_KEY_BYTES: usize = 512;
const MAX_WORKSPACE_BYTES: usize = 131_072;

fn configure(db: &Connection) -> Result<()> {
    db.busy_timeout(Duration::ZERO)?;
    db.execute_batch("PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON;")?;
    Ok(())
}

impl Store {
    pub fn open(path: impl AsRef<Path>, limits: Limits, clock: &mut dyn Clock) -> Result<Self> {
        let path = path.as_ref();
        let steps = schema::steps();
        if limits.max_operations > MAX_TURNS {
            return Err(Error::InvalidLimit {
                name: "max_operations",
                maximum: MAX_TURNS,
            });
        }
        if limits.max_input_bytes > MAX_LINE_BYTES {
            return Err(Error::InvalidLimit {
                name: "max_input_bytes",
                maximum: MAX_LINE_BYTES as u64,
            });
        }
        // Never let SQLite replace a missing file. An empty inode from a previous open is reusable.
        match OpenOptions::new().write(true).create_new(true).open(path) {
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(Error::Io(e)),
        }
        let metadata = path.metadata().map_err(Error::Io)?;
        if !metadata.is_file() {
            return Err(Error::MalformedDatabase);
        }
        #[cfg(unix)]
        let header_guard = schema::HeaderGuard::claim(&metadata)?;
        if metadata.len() != 0 {
            schema::inspect_header(path, steps.len())?;
        }
        let mut db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        configure(&db)?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Exclusive)?;
        // Check again under the writer lock, after any hot-journal rollback.
        let empty = path.metadata().map_err(Error::Io)?.len() == 0;
        let version = schema::inspect(&tx, empty, steps)?;
        let journal: String = tx.pragma_query_value(None, "journal_mode", |row| row.get(0))?;
        if journal != "delete" {
            return Err(Error::ForeignDatabase);
        }
        schema::migrate(&tx, version, steps)?;
        if version != steps.len() {
            schema::validate_objects(&tx, &steps[steps.len() - 1])?;
        }
        while let Some(id) = facts::in_flight(&tx)? {
            let mut session = facts::load(&tx, &id)?;
            let attempt = session
                .snapshot()
                .attempt
                .as_ref()
                .filter(|a| a.outcome.is_none())
                .ok_or(Error::CorruptFacts)?
                .id
                .clone();
            let transition = core::decide(
                &session,
                Input::ChannelLost { attempt: &attempt },
                core::Context {
                    ids: &mut NoIds,
                    now_ms: clock.now_ms(),
                    limits,
                },
            )?;
            let writer = match session.snapshot().writer {
                core::WriterState::Live { writer, .. } => Some(writer),
                _ => None,
            };
            facts::persist(&tx, &mut session, &transition.events)?;
            if let Some(writer) = writer {
                recover_writer(&tx, &id, writer, clock, limits)?;
            }
        }
        while let Some((id, writer)) = facts::live_writer(&tx)? {
            recover_writer(&tx, &id, writer, clock, limits)?;
        }
        tx.commit().map_err(|_| Error::WriteUncertain)?;
        Ok(Self {
            db,
            #[cfg(unix)]
            _header_guard: header_guard,
            limits,
            poisoned: false,
            chat: None,
            #[cfg(test)]
            fault: None,
        })
    }

    fn check(&self) -> Result<()> {
        if self.poisoned {
            Err(Error::WriteUncertain)
        } else {
            Ok(())
        }
    }

    fn write<T>(
        &mut self,
        change: impl FnOnce(&Transaction<'_>, Limits) -> Result<T>,
    ) -> Result<T> {
        self.transaction(change, false, false)
    }

    fn transaction<T>(
        &mut self,
        change: impl FnOnce(&Transaction<'_>, Limits) -> Result<T>,
        admission: bool,
        starting: bool,
    ) -> Result<T> {
        self.check()?;
        #[cfg(not(test))]
        let _ = (admission, starting);
        let tx = self
            .db
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = match change(&tx, self.limits) {
            Ok(value) => value,
            Err(err) => {
                if tx.rollback().is_err() {
                    self.poisoned = true;
                    return Err(Error::WriteUncertain);
                }
                return Err(err);
            }
        };
        #[cfg(test)]
        if admission && self.fault == Some(Fault::BeforeCommit) {
            std::process::exit(81);
        }
        if tx.commit().is_err() {
            self.poisoned = true;
            return Err(Error::WriteUncertain);
        }
        #[cfg(test)]
        match self.fault {
            Some(Fault::AfterCommit) if admission => std::process::exit(82),
            Some(Fault::Starting) if starting => std::process::exit(83),
            _ => {}
        }
        Ok(value)
    }

    /// Install a grant from trusted local administration. Provision unpredictable tokens outside the store.
    /// Existing grants are not overwritten; revocation is irreversible for that token and scope.
    pub fn add_grant(
        &mut self,
        auth: Credentials<'_>,
        scope: Scope<'_>,
        access: Access,
        clock: &mut dyn Clock,
    ) -> Result<()> {
        self.write(|tx, _| {
            let (kind, target) = scope.key();
            key(auth.client.as_str())?;
            key(auth.token)?;
            if let Scope::WorkspaceCreate(path) = scope {
                workspace_key(path)?;
            }
            if let Scope::Session(id) = scope {
                facts::load(tx, id)?;
            }
            tx.prepare_cached("INSERT INTO grants VALUES (?1,?2,?3,?4,?5,?6,?7,?8,NULL)")?
                .execute(params![
                    auth.client.as_str(),
                    auth.token,
                    kind,
                    target,
                    access.view,
                    access.control,
                    access.approve,
                    facts::integer(clock.now_ms())?
                ])?;
            Ok(())
        })
    }

    pub fn revoke_grant(
        &mut self,
        auth: Credentials<'_>,
        scope: Scope<'_>,
        clock: &mut dyn Clock,
    ) -> Result<usize> {
        self.write(|tx, _| {
            let (kind, target) = scope.key();
            Ok(tx.prepare_cached("UPDATE grants SET revoked_ms=?5 WHERE client_id=?1 AND token=?2 AND scope=?3 AND target=?4 AND revoked_ms IS NULL")?.execute(params![auth.client.as_str(), auth.token, kind, target, facts::integer(clock.now_ms())?])?)
        })
    }

    /// Health queries accept any current grant. Scoped operations still check their own access.
    pub fn has_grant(&self, auth: Credentials<'_>) -> Result<bool> {
        self.check()?;
        Ok(self.db.prepare_cached("SELECT EXISTS(SELECT 1 FROM grants WHERE client_id=?1 AND token=?2 AND revoked_ms IS NULL)")?
            .query_row(params![auth.client.as_str(), auth.token], |r| r.get(0))?)
    }

    pub fn create(
        &mut self,
        intent: Intent<'_>,
        request: NewSession<'_>,
        ids: &mut dyn Ids,
        clock: &mut dyn Clock,
    ) -> Result<Transition> {
        let chat = self.chat.clone();
        self.transaction(
            |tx, limits| {
                validate_intent(intent)?;
                let NewSession {
                    kind,
                    workspace,
                    predecessor,
                } = request;
                if let Some(path) = &workspace {
                    workspace_key(path)?;
                }
                let scope = match (kind, workspace.as_deref()) {
                    (SessionKind::Job, Some(path)) => Scope::WorkspaceCreate(path),
                    _ => Scope::BotCreate,
                };
                if chat.is_some() {
                    allow(
                        kind == SessionKind::Job && workspace.is_some() && predecessor.is_none(),
                    )?;
                }
                let stored = lookup_intent(tx, intent)?;
                let (access, prior) = if let Some(op) = &stored {
                    // Only an authorized viewer of the original Session can recover its receipt.
                    (
                        grant(
                            tx,
                            intent.credentials,
                            Scope::Session(&op.receipt.session_id),
                            chat.as_ref(),
                        )?,
                        None,
                    )
                } else {
                    let access = grant(tx, intent.credentials, scope, chat.as_ref())?;
                    allow(access.view && access.control)?;
                    let prior = predecessor
                        .map(|id| {
                            let access =
                                grant(tx, intent.credentials, Scope::Session(id), chat.as_ref())?;
                            allow(access.view && access.control)?;
                            facts::load(tx, id)
                        })
                        .transpose()?;
                    (access, prior)
                };
                let now_ms = clock.now_ms();
                let creation = core::create(
                    core::Create {
                        client: intent.credentials.client,
                        access,
                        intent: intent.id,
                        canonical: intent.canonical,
                        stored: stored.as_ref(),
                        kind,
                        workspace,
                        predecessor: prior.as_ref(),
                    },
                    core::Context {
                        ids,
                        now_ms,
                        limits,
                    },
                )?;
                if let Some(session) = creation.session {
                    if let Some(path) = &session.snapshot().workspace {
                        facts::check_workspace(tx, path, &session.snapshot().id)?;
                    }
                    facts::insert_session(tx, &session, &creation.transition.events, now_ms)?;
                    if let Some(route) = &chat {
                        tx.execute(
                            "UPDATE sessions SET route=?1 WHERE id=?2",
                            params![route.key, session.snapshot().id.as_str()],
                        )?;
                    }
                    if let (Some(mut prior), Some(event)) = (prior, creation.predecessor_event) {
                        facts::persist(tx, &mut prior, &[event])?;
                    }
                    let (kind, target) = Scope::Session(&session.snapshot().id).key();
                    tx.prepare_cached("INSERT INTO grants VALUES (?1,?2,?3,?4,?5,?6,?7,?8,NULL)")?
                        .execute(params![
                            intent.credentials.client.as_str(),
                            intent.credentials.token,
                            kind,
                            target,
                            access.view,
                            access.control,
                            access.approve,
                            facts::integer(now_ms)?
                        ])?;
                    save_operation(tx, intent, &creation.transition, now_ms)?;
                }
                Ok(creation.transition)
            },
            true,
            false,
        )
    }

    pub fn admit(
        &mut self,
        intent: Intent<'_>,
        id: &SessionId,
        command: Command,
        ids: &mut dyn Ids,
        clock: &mut dyn Clock,
    ) -> Result<Transition> {
        let chat = self.chat.clone();
        self.transaction(
            |tx, limits| {
                validate_intent(intent)?;
                let access = grant(tx, intent.credentials, Scope::Session(id), chat.as_ref())?;
                allow(access.view)?;
                let mut session = facts::load(tx, id)?;
                let stored = lookup_intent(tx, intent)?;
                if let Some(op) = &stored {
                    allow(
                        grant(
                            tx,
                            intent.credentials,
                            Scope::Session(&op.receipt.session_id),
                            chat.as_ref(),
                        )?
                        .view,
                    )?;
                }
                let now_ms = clock.now_ms();
                let transition = core::decide(
                    &session,
                    Input::Client {
                        client: intent.credentials.client,
                        access,
                        intent: intent.id,
                        canonical: intent.canonical,
                        stored: stored.as_ref(),
                        command,
                    },
                    core::Context {
                        ids,
                        now_ms,
                        limits,
                    },
                )?;
                if transition.is_new {
                    facts::persist(tx, &mut session, &transition.events)?;
                    save_operation(tx, intent, &transition, now_ms)?;
                }
                Ok(transition)
            },
            true,
            false,
        )
    }

    pub fn observe(
        &mut self,
        id: &SessionId,
        attempt: &AttemptId,
        observation: Observation,
        ids: &mut dyn Ids,
        clock: &mut dyn Clock,
    ) -> Result<Transition> {
        let starting = observation == Observation::Starting;
        self.transaction(
            |tx, limits| {
                facts::validate_observation(&observation)?;
                observe(
                    tx,
                    id,
                    Input::Worker {
                        attempt,
                        observation,
                    },
                    core::Context {
                        ids,
                        now_ms: clock.now_ms(),
                        limits,
                    },
                )
            },
            false,
            starting,
        )
    }

    /// Commit the writer intent before calling the runner.
    pub fn writer_started(&mut self, id: &SessionId, clock: &mut dyn Clock) -> Result<u64> {
        let transition = self.writer_observation(id, Input::WriterStarted, clock)?;
        let [
            core::Event {
                kind: core::EventKind::WriterStarted { writer },
                ..
            },
        ] = transition.events.as_slice()
        else {
            unreachable!("a committed writer intent has one WriterStarted event");
        };
        Ok(*writer)
    }

    /// Record cleanup for the named writer; fence its in-flight attempt first.
    pub fn writer_stopped(
        &mut self,
        id: &SessionId,
        writer: u64,
        proven: bool,
        reason: String,
        clock: &mut dyn Clock,
    ) -> Result<Transition> {
        if reason.len() > MAX_LINE_BYTES {
            return Err(core::Error::InvalidRequest.into());
        }
        self.writer_observation(
            id,
            Input::WriterStopped {
                writer,
                proven,
                reason,
            },
            clock,
        )
    }

    fn writer_observation(
        &mut self,
        id: &SessionId,
        input: Input<'_>,
        clock: &mut dyn Clock,
    ) -> Result<Transition> {
        self.write(|tx, limits| {
            observe(
                tx,
                id,
                input,
                core::Context {
                    ids: &mut NoIds,
                    now_ms: clock.now_ms(),
                    limits,
                },
            )
        })
    }

    /// Private adapter state. Reserve half the line for the rest of `start`; the runner
    /// still validates the actual assembled line against the wire limit.
    pub fn set_native_ref(&mut self, id: &SessionId, json: &str) -> Result<()> {
        self.write(|tx, _| {
            if json.len() > MAX_LINE_BYTES / 2 {
                return Err(core::Error::LimitExceeded.into());
            }
            let value: vocs_engine_protocol::Object =
                serde_json::from_str(json).map_err(|_| core::Error::InvalidRequest)?;
            let canonical =
                serde_json::to_string(&value).map_err(|_| core::Error::InvalidRequest)?;
            if canonical.len() > MAX_LINE_BYTES / 2 {
                return Err(core::Error::LimitExceeded.into());
            }
            if tx
                .prepare_cached("UPDATE sessions SET native_ref=?2 WHERE id=?1")?
                .execute(params![id.as_str(), canonical])?
                != 1
            {
                return Err(core::Error::NotFound.into());
            }
            Ok(())
        })
    }

    pub fn native_ref(&self, id: &SessionId) -> Result<Option<vocs_engine_protocol::Object>> {
        self.check()?;
        let json = self
            .db
            .prepare_cached("SELECT native_ref FROM sessions WHERE id=?1")?
            .query_row([id.as_str()], |r| r.get::<_, Option<String>>(0))
            .optional()?
            .ok_or(core::Error::NotFound)?;
        json.map(|json| {
            if json.len() > MAX_LINE_BYTES / 2 {
                return Err(Error::CorruptFacts);
            }
            serde_json::from_str(&json).map_err(|_| Error::CorruptFacts)
        })
        .transpose()
    }

    pub fn channel_lost(
        &mut self,
        id: &SessionId,
        attempt: &AttemptId,
        clock: &mut dyn Clock,
    ) -> Result<Transition> {
        self.write(|tx, limits| {
            observe(
                tx,
                id,
                Input::ChannelLost { attempt },
                core::Context {
                    ids: &mut NoIds,
                    now_ms: clock.now_ms(),
                    limits,
                },
            )
        })
    }

    pub fn snapshot(&self, auth: Credentials<'_>, id: &SessionId) -> Result<Snapshot> {
        self.check()?;
        allow(grant(&self.db, auth, Scope::Session(id), self.chat.as_ref())?.view)?;
        Ok(facts::load(&self.db, id)?.into())
    }

    /// Return at most `count` events fitting a v1 `ReplyBody::Events` for this correlation ID.
    pub fn events(
        &self,
        auth: Credentials<'_>,
        id: &SessionId,
        after: u64,
        count: usize,
        request_id: &str,
    ) -> Result<EventPage> {
        self.check()?;
        allow(grant(&self.db, auth, Scope::Session(id), self.chat.as_ref())?.view)?;
        facts::page(&self.db, id, after, count, request_id)
    }

    pub fn operation(&self, auth: Credentials<'_>, id: &OperationId) -> Result<Receipt> {
        self.check()?;
        // Join the grant before returning anything, including existence of someone else's receipt.
        let receipt = self.db.prepare_cached("SELECT o.id,o.session_id,o.revision,o.generation FROM operations o JOIN grants g ON g.scope='session' AND g.target=o.session_id WHERE o.id=?1 AND g.client_id=?2 AND g.token=?3 AND g.revoked_ms IS NULL AND g.can_view=1")?.query_row(params![id.as_str(), auth.client.as_str(), auth.token], facts::receipt).optional()?.ok_or(core::Error::NotFound)?;
        allow(
            grant(
                &self.db,
                auth,
                Scope::Session(&receipt.session_id),
                self.chat.as_ref(),
            )?
            .view,
        )?;
        Ok(receipt)
    }
}

fn recover_writer(
    db: &Connection,
    id: &SessionId,
    writer: u64,
    clock: &mut dyn Clock,
    limits: Limits,
) -> Result<()> {
    observe(
        db,
        id,
        Input::WriterStopped {
            writer,
            proven: false,
            reason: "engine restarted".into(),
        },
        core::Context {
            ids: &mut NoIds,
            now_ms: clock.now_ms(),
            limits,
        },
    )?;
    Ok(())
}

fn observe(
    tx: &Connection,
    id: &SessionId,
    input: Input<'_>,
    ctx: core::Context<'_>,
) -> Result<Transition> {
    let mut session = facts::load(tx, id)?;
    let transition = core::decide(&session, input, ctx)?;
    facts::persist(tx, &mut session, &transition.events)?;
    Ok(transition)
}

struct NoIds;
impl Ids for NoIds {
    fn next(&mut self, _: core::IdKind) -> String {
        unreachable!("channel loss cannot allocate identifiers")
    }
}

fn allow(allowed: bool) -> Result<()> {
    if allowed {
        Ok(())
    } else {
        Err(core::Error::NotAuthorized.into())
    }
}
fn key(key: &str) -> Result<()> {
    if key.is_empty() || key.len() > MAX_KEY_BYTES || key.contains('\0') {
        return Err(core::Error::InvalidRequest.into());
    }
    Ok(())
}
fn workspace_key(key: &str) -> Result<()> {
    if key.is_empty() || key.len() > MAX_WORKSPACE_BYTES || key.contains('\0') {
        return Err(core::Error::InvalidRequest.into());
    }
    Ok(())
}
fn validate_intent(intent: Intent<'_>) -> Result<()> {
    if intent.canonical.is_empty() {
        return Err(core::Error::InvalidRequest.into());
    }
    if intent.canonical.len() > MAX_LINE_BYTES {
        return Err(core::Error::LimitExceeded.into());
    }
    Ok(())
}
fn grant(
    db: &Connection,
    auth: Credentials<'_>,
    scope: Scope<'_>,
    chat: Option<&ChatRoute>,
) -> Result<Access> {
    chat::check(db, auth, scope, chat)?;
    let (kind, target) = scope.key();
    Ok(db.prepare_cached("SELECT can_view,can_control,can_approve FROM grants WHERE client_id=?1 AND token=?2 AND scope=?3 AND target=?4 AND revoked_ms IS NULL")?.query_row(params![auth.client.as_str(), auth.token, kind, target], |r| Ok(Access { view: r.get(0)?, control: r.get(1)?, approve: r.get(2)? })).optional()?.unwrap_or_default())
}
fn lookup_intent(db: &Connection, intent: Intent<'_>) -> Result<Option<StoredOperation>> {
    Ok(db.prepare_cached("SELECT id,session_id,revision,generation,canonical FROM operations WHERE client_id=?1 AND intent_id=?2")?.query_row(params![intent.credentials.client.as_str(), intent.id.as_str()], |r| Ok(StoredOperation { canonical: r.get(4)?, receipt: facts::receipt(r)? })).optional()?)
}
fn save_operation(
    db: &Connection,
    intent: Intent<'_>,
    transition: &Transition,
    now_ms: u64,
) -> Result<()> {
    let r = transition.receipt.as_ref().ok_or(Error::CorruptFacts)?;
    db.prepare_cached("INSERT INTO operations VALUES (?1,?2,?3,?4,?5,?6,?7,?8)")?
        .execute(params![
            r.operation_id.as_str(),
            r.session_id.as_str(),
            intent.credentials.client.as_str(),
            intent.id.as_str(),
            intent.canonical,
            facts::integer(r.revision)?,
            facts::integer(r.generation)?,
            facts::integer(now_ms)?
        ])?;
    Ok(())
}

#[cfg(test)]
#[derive(Clone, Copy, PartialEq, Eq)]
enum Fault {
    BeforeCommit,
    AfterCommit,
    Starting,
}

#[cfg(test)]
mod tests;
