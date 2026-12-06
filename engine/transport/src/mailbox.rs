use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsStr;
use std::fmt::Write as _;
use std::fs::{self, File, FileTimes, Metadata, TryLockError};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant, SystemTime};

use serde::Serialize;
use serde::de::DeserializeOwned;
use vocs_engine_protocol::{ErrorCode, MAX_LINE_BYTES, Reply, ReplyBody, Version};

#[cfg(target_os = "linux")]
use crate::linux as platform;
#[cfg(windows)]
use crate::windows as platform;
use crate::{ClientTransport, EngineTransport, Error, Frame, PrivateDir, Transport};

const PENDING_LIMIT: usize = 64;
const REPLY_AGE: Duration = Duration::from_secs(60);
const WAIT_INTERVAL: Duration = Duration::from_millis(10);
const REPLY_RETRY_BACKOFF: Duration = Duration::from_millis(50);

pub trait Clock: Send + Sync {
    fn now(&self) -> SystemTime;
    fn monotonic(&self) -> Instant {
        Instant::now()
    }
}

struct WallClock;
impl Clock for WallClock {
    fn now(&self) -> SystemTime {
        SystemTime::now()
    }
}

/// Both directories and both persistent lock files belong to one state directory.
/// Lock files are never unlinked: OS locks are released even on process exit.
#[derive(Clone)]
pub struct FileMailbox {
    dirs: Arc<Directories>,
}

struct Directories {
    root: PrivateDir,
    requests: PrivateDir,
    replies: PrivateDir,
}

impl FileMailbox {
    pub const MAX_PENDING: usize = PENDING_LIMIT;
    pub const MAX_REPLY_AGE: Duration = REPLY_AGE;

    pub fn open(root: PrivateDir) -> Result<Self, Error> {
        Ok(Self {
            dirs: Arc::new(Directories {
                requests: PrivateDir::create(&root.path().join("requests"))?,
                replies: PrivateDir::create(&root.path().join("replies"))?,
                root,
            }),
        })
    }

    pub fn engine(&self) -> Result<MailboxEngine, Error> {
        self.engine_with_clock(WallClock)
    }

    pub fn engine_with_clock(&self, clock: impl Clock + 'static) -> Result<MailboxEngine, Error> {
        let lock = lock_file(&self.dirs.root.path().join("engine.lock"))?;
        if !try_lock(&lock)? {
            return Err(Error::EngineAlreadyRunning);
        }

        Ok(MailboxEngine {
            mailbox: self.clone(),
            pending: None,
            reply_retry_at: HashMap::new(),
            blocked: HashSet::new(),
            issues: VecDeque::new(),
            clock: Box::new(clock),
            _lock: lock,
        })
    }

    fn submit(&self, bytes: &[u8], start: Instant, timeout: Duration) -> Result<String, Error> {
        let dir = self.dirs.requests.path();
        let name = random_name()?;
        let stage = Stage::write(dir, bytes)?;
        let lock = lock_file(&self.dirs.root.path().join("publish.lock"))?;
        while !try_lock(&lock)? {
            wait(start, timeout)?;
        }
        if start.elapsed() >= timeout {
            return Err(Error::TimedOut);
        }
        let mut count = 0;
        let mut modified = None;
        for entry in fs::read_dir(dir).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            if retired(&entry.path()) || staging(&entry.path()) {
                continue;
            }
            let Some(meta) = entry_metadata(&entry)? else {
                continue;
            };
            count += 1;
            if regular(&meta) {
                let time = meta.modified().map_err(io_error)?;
                modified = modified.max(Some(time));
            }
        }
        if count >= PENDING_LIMIT {
            return Err(Error::QueueFull);
        }
        // Only publishers share this lock. Give successive pending files distinct order
        // stamps even on coarse filesystems or when the wall clock moves backwards.
        let now = SystemTime::now();
        let stamp = if let Some(prev) = modified {
            prev.checked_add(Duration::from_secs(1))
                .ok_or(Error::Io)?
                .max(now)
        } else {
            now
        };
        if stat(&self.dirs.replies.path().join(&name))?.is_some() {
            return Err(Error::Io);
        }
        stage.rename(&dir.join(&name), stamp)?;
        drop(lock);
        let _ = flush_directory(dir); // The rename already made the request visible.
        Ok(name)
    }
}

impl Transport for FileMailbox {
    type Engine = MailboxEngine;

    fn engine(&self) -> Result<Self::Engine, Error> {
        self.engine_with_clock(WallClock)
    }
}

impl ClientTransport for FileMailbox {
    fn send(
        &self,
        frame: &Frame,
        expected_id: Option<&str>,
        timeout: Duration,
    ) -> Result<Reply, Error> {
        let start = Instant::now();
        let name = self.submit(&encode(frame)?, start, timeout)?;
        self.collect(&name, expected_id, start, timeout)
    }
}

const REJECTION_MESSAGE: &str = "Invalid mailbox frame";

impl FileMailbox {
    fn collect(
        &self,
        name: &str,
        expected_id: Option<&str>,
        start: Instant,
        timeout: Duration,
    ) -> Result<Reply, Error> {
        let request = self.dirs.requests.path().join(name);
        let reply_path = self.dirs.replies.path().join(name);
        loop {
            if start.elapsed() >= timeout {
                return Err(Error::TimedOut);
            }
            // A recovering engine needs the reply until it retires the request.
            if stat(&request)?.is_none() {
                let result = read_frame::<Reply>(&reply_path);
                if !matches!(result, Ok(None) | Err(Error::Io)) {
                    discard(&reply_path)?;
                    let reply = result?.ok_or(Error::Io)?;
                    let rejected = reply.request_id.is_empty()
                        && matches!(&reply.result,
                        ReplyBody::Error { code: ErrorCode::InvalidRequest, message }
                            if message == REJECTION_MESSAGE);
                    if !rejected && expected_id.is_some_and(|id| reply.request_id != id) {
                        return Err(Error::ReplyMismatch);
                    }
                    return Ok(reply);
                }
            }
            wait(start, timeout)?;
        }
    }
}

pub struct MailboxEngine {
    mailbox: FileMailbox,
    pending: Option<PathBuf>,
    reply_retry_at: HashMap<PathBuf, Instant>,
    blocked: HashSet<PathBuf>,
    issues: VecDeque<Error>,
    clock: Box<dyn Clock>,
    _lock: File,
}

impl MailboxEngine {
    fn notice(&mut self, error: Error) {
        if !self.issues.contains(&error) {
            self.issues.push_back(error);
        }
    }

    fn cleanup(&mut self, path: &Path, remove: impl FnOnce(&Path) -> Result<(), Error>) {
        if remove(path).is_ok() {
            self.blocked.remove(path);
        } else if self.blocked.insert(path.into()) {
            self.notice(Error::CleanupFailed);
        }
    }

    /// Also called by `take`; call periodically while other engine work is active.
    pub fn prune_replies(&mut self) -> Result<(), Error> {
        let dirs = self.mailbox.dirs.clone();
        let now = self.clock.now();
        self.blocked.retain(|path| !matches!(stat(path), Ok(None)));
        for entry in fs::read_dir(dirs.replies.path()).map_err(io_error)? {
            let Ok(entry) = entry else {
                self.notice(Error::Io);
                continue;
            };
            let Ok(Some(meta)) = entry_metadata(&entry) else {
                continue;
            };
            if expired(now, &meta)
                && matches!(
                    stat(&dirs.requests.path().join(entry.file_name())),
                    Ok(None)
                )
            {
                self.cleanup(&entry.path(), discard);
            }
        }
        Ok(())
    }

    fn take_with(
        &mut self,
        read: impl Fn(&Path) -> Result<Option<Frame>, Error>,
    ) -> Result<Option<Frame>, Error> {
        if self.pending.is_some() {
            return Err(Error::RequestInFlight);
        }
        if let Err(error) = self.prune_replies() {
            self.notice(error);
        }
        let dirs = self.mailbox.dirs.clone();
        let mut entries = Vec::new();
        for entry in fs::read_dir(dirs.requests.path()).map_err(io_error)? {
            let Ok(entry) = entry else {
                self.notice(Error::Io);
                continue;
            };
            let path = entry.path();
            let meta = match entry_metadata(&entry) {
                Ok(Some(meta)) => meta,
                Ok(None) => continue,
                Err(error) => {
                    self.notice(error);
                    continue;
                }
            };
            if retired(&path) || staging(&path) && expired(SystemTime::now(), &meta) {
                self.cleanup(&path, discard);
            } else if !staging(&path) {
                if let Ok(time) = meta.modified() {
                    entries.push((time, path));
                } else {
                    self.notice(Error::Io);
                }
            }
        }
        entries.sort_unstable();
        let now = self.clock.monotonic();
        self.reply_retry_at.retain(|_, retry_at| *retry_at > now);
        for (_, path) in entries {
            if self.reply_retry_at.contains_key(&path) {
                continue;
            }
            let name = path.file_name().ok_or(Error::Io)?;
            match stat(&dirs.replies.path().join(name)) {
                Ok(Some(_)) => {
                    // The reply may have survived a failed directory flush or an engine restart.
                    if flush_directory(dirs.replies.path()).is_ok() {
                        self.cleanup(&path, retire);
                    } else {
                        self.notice(Error::DirectoryFlushFailed);
                    }
                    continue;
                }
                Ok(None) => (),
                Err(error) => {
                    self.notice(error);
                    continue;
                }
            }
            let parsed = if mailbox_name(name).is_some() {
                read(&path)
            } else {
                Err(Error::InvalidFrameName)
            };
            match parsed {
                Ok(Some(frame)) => {
                    self.pending = Some(path);
                    return Ok(Some(frame));
                }
                Ok(None) => (),
                Err(
                    Error::FrameTooLarge
                    | Error::MalformedFrame
                    | Error::NonUtf8Frame
                    | Error::NonRegularFrame
                    | Error::InvalidFrameName,
                ) => {
                    let rejection = Reply {
                        v: Version,
                        request_id: String::new(),
                        result: ReplyBody::Error {
                            code: ErrorCode::InvalidRequest,
                            message: REJECTION_MESSAGE.into(),
                        },
                    };
                    if let Err(error) = self.try_publish(path, &rejection, flush_directory) {
                        self.notice(error);
                    }
                }
                Err(error) => self.notice(error),
            }
        }
        Ok(None)
    }

    fn publish_answer(
        &mut self,
        path: &Path,
        reply: &Reply,
        flush: impl FnOnce(&Path) -> io::Result<()>,
    ) -> Result<(), Error> {
        let dirs = self.mailbox.dirs.clone();
        let dir = dirs.replies.path();
        let name = path.file_name().ok_or(Error::Io)?;
        Stage::write(dir, &encode(reply)?)?.rename(&dir.join(name), self.clock.now())?;
        if flush(dir).is_err() {
            self.notice(Error::DirectoryFlushFailed);
        } else {
            self.cleanup(path, retire);
        }
        Ok(())
    }

    fn reply_with(
        &mut self,
        reply: &Reply,
        flush: impl FnOnce(&Path) -> io::Result<()>,
    ) -> Result<(), Error> {
        let path = self.pending.take().ok_or(Error::NoRequestInFlight)?;
        self.try_publish(path, reply, flush)
    }

    fn try_publish(
        &mut self,
        path: PathBuf,
        reply: &Reply,
        flush: impl FnOnce(&Path) -> io::Result<()>,
    ) -> Result<(), Error> {
        let result = self.publish_answer(&path, reply, flush);
        if result.is_err() {
            // Leave the request on disk. Other requests can be served during its cooldown.
            self.reply_retry_at
                .insert(path, self.clock.monotonic() + REPLY_RETRY_BACKOFF);
        }
        result
    }
}

impl EngineTransport for MailboxEngine {
    fn next_issue(&mut self) -> Option<Error> {
        self.issues.pop_front()
    }

    fn take(&mut self) -> Result<Option<Frame>, Error> {
        self.take_with(read_frame)
    }

    fn reply(&mut self, reply: &Reply) -> Result<(), Error> {
        self.reply_with(reply, flush_directory)
    }
}

fn expired(now: SystemTime, meta: &Metadata) -> bool {
    meta.modified()
        .ok()
        .and_then(|time| now.duration_since(time).ok())
        .is_some_and(|age| age >= REPLY_AGE)
}

fn io_error(_: io::Error) -> Error {
    Error::Io
}

fn entry_metadata(entry: &fs::DirEntry) -> Result<Option<Metadata>, Error> {
    match entry.metadata() {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(Error::Io),
    }
}

fn stat(path: &Path) -> Result<Option<Metadata>, Error> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(Error::Io),
    }
}

fn regular(meta: &Metadata) -> bool {
    #[cfg(windows)]
    if platform::is_reparse(meta) {
        return false;
    }
    meta.is_file()
}

fn lock_file(path: &Path) -> Result<File, Error> {
    let file = match platform::create_file(path) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
            if !stat(path)?.is_some_and(|meta| regular(&meta)) {
                return Err(Error::NonRegularFrame);
            }
            platform::open_file(path, true).map_err(io_error)?
        }
        Err(_) => return Err(Error::Io),
    };
    if !regular(&file.metadata().map_err(io_error)?) {
        return Err(Error::NonRegularFrame);
    }
    Ok(file)
}

fn try_lock(file: &File) -> Result<bool, Error> {
    match file.try_lock() {
        Ok(()) => Ok(true),
        Err(TryLockError::WouldBlock) => Ok(false),
        Err(_) => Err(Error::Io),
    }
}

fn wait(start: Instant, timeout: Duration) -> Result<(), Error> {
    let remaining = timeout
        .checked_sub(start.elapsed())
        .ok_or(Error::TimedOut)?;
    if remaining.is_zero() {
        return Err(Error::TimedOut);
    }
    thread::sleep(remaining.min(WAIT_INTERVAL));
    Ok(())
}

fn random_name() -> Result<String, Error> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| Error::EntropyUnavailable)?;
    let mut name = String::with_capacity(32);
    for byte in bytes {
        write!(name, "{byte:02x}").map_err(|_| Error::Io)?;
    }
    Ok(name)
}

fn mailbox_name(name: &OsStr) -> Option<&str> {
    let s = name.to_str()?;
    (s.len() == 32
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
    .then_some(s)
}

fn staging(path: &Path) -> bool {
    path.extension() == Some(OsStr::new("tmp")) && path.file_stem().and_then(mailbox_name).is_some()
}

fn retired(path: &Path) -> bool {
    path.extension() == Some(OsStr::new("retired"))
        && path.file_stem().and_then(mailbox_name).is_some()
}

fn retire(path: &Path) -> Result<(), Error> {
    #[cfg(windows)]
    {
        // A polling client must see either a live request or a missing name,
        // never Windows' transient access-denied state during deletion.
        if stat(path)?.is_some_and(|meta| !regular(&meta)) {
            return discard(path);
        }
        let retired = path.with_extension("retired");
        match platform::publish(path, &retired) {
            Ok(()) => discard(&retired),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(Error::Io),
        }
    }
    #[cfg(target_os = "linux")]
    discard(path)
}

fn discard(path: &Path) -> Result<(), Error> {
    #[cfg(windows)]
    let result = platform::discard(path);
    #[cfg(target_os = "linux")]
    let result = match stat(path)? {
        Some(meta) if meta.is_dir() => fs::remove_dir(path),
        Some(_) => fs::remove_file(path),
        None => return Ok(()),
    };
    match result {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(Error::Io),
    }
}

struct Stage {
    path: Option<PathBuf>,
    file: Option<File>,
}

impl Stage {
    fn write(dir: &Path, bytes: &[u8]) -> Result<Self, Error> {
        let path = dir.join(format!("{}.tmp", random_name()?));
        let file = platform::create_file(&path).map_err(io_error)?;
        let mut stage = Self {
            path: Some(path),
            file: Some(file),
        };
        let file = stage.file.as_mut().ok_or(Error::Io)?;
        file.write_all(bytes).map_err(io_error)?;
        file.sync_all().map_err(io_error)?;
        Ok(stage)
    }

    fn rename(mut self, to: &Path, stamp: SystemTime) -> Result<(), Error> {
        let file = self.file.take().ok_or(Error::Io)?;
        file.set_times(FileTimes::new().set_modified(stamp))
            .map_err(io_error)?;
        drop(file);
        platform::publish(self.path.as_deref().ok_or(Error::Io)?, to).map_err(io_error)?;
        self.path = None;
        Ok(())
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        drop(self.file.take());
        if let Some(path) = &self.path {
            let _ = discard(path);
        }
    }
}

#[cfg(target_os = "linux")]
use platform::flush_directory;

#[cfg(windows)]
fn flush_directory(_: &Path) -> io::Result<()> {
    // MoveFileExW requests write-through.
    Ok(())
}

fn read_frame<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, Error> {
    read_frame_into(path, &mut Vec::new(), || ())
}

fn read_frame_into<T: DeserializeOwned>(
    path: &Path,
    bytes: &mut Vec<u8>,
    before_read: impl FnOnce(),
) -> Result<Option<T>, Error> {
    let Some(meta) = stat(path)? else {
        return Ok(None);
    };
    let size = frame_size(&meta)?;
    let file = match platform::open_file(path, false) {
        Ok(file) => file,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Error::Io),
    };
    frame_size(&file.metadata().map_err(io_error)?)?;
    bytes.reserve(size);
    before_read();
    (&file)
        .take(MAX_LINE_BYTES as u64)
        .read_to_end(bytes)
        .map_err(io_error)?;
    if bytes.len() != frame_size(&file.metadata().map_err(io_error)?)? {
        return Err(Error::Io);
    }
    let text = std::str::from_utf8(bytes).map_err(|_| Error::NonUtf8Frame)?;
    serde_json::from_str(text)
        .map(Some)
        .map_err(|_| Error::MalformedFrame)
}

fn frame_size(meta: &Metadata) -> Result<usize, Error> {
    if !regular(meta) {
        return Err(Error::NonRegularFrame);
    }
    if meta.len() > MAX_LINE_BYTES as u64 {
        return Err(Error::FrameTooLarge);
    }
    Ok(meta.len() as usize)
}

fn encode(frame: &impl Serialize) -> Result<Vec<u8>, Error> {
    #[derive(Default)]
    struct Bounded {
        bytes: Vec<u8>,
        limited: bool,
    }
    impl Write for Bounded {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if bytes.len() > MAX_LINE_BYTES - self.bytes.len() {
                self.limited = true;
                return Err(io::ErrorKind::FileTooLarge.into());
            }
            self.bytes.write(bytes)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let mut out = Bounded::default();
    serde_json::to_writer(&mut out, frame).map_err(|_| {
        if out.limited {
            Error::FrameTooLarge
        } else {
            Error::MalformedFrame
        }
    })?;
    Ok(out.bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{Fixture, TIMEOUT, frame, reply, until};
    use std::sync::atomic::{AtomicU64, Ordering};
    use vocs_engine_protocol::Request;

    fn open(fixture: &Fixture) -> FileMailbox {
        FileMailbox::open(PrivateDir::open(&fixture.0).unwrap()).unwrap()
    }

    #[test]
    fn malformed_file_gets_a_wire_reply() {
        let fixture = Fixture::new();
        let mailbox = open(&fixture);
        let mut engine = mailbox.engine().unwrap();
        let name = mailbox
            .submit(b"{bad json}", Instant::now(), TIMEOUT)
            .unwrap();
        let _ = engine.take();
        let path = fixture.0.join("replies").join(name);
        let answer = read_frame::<Reply>(&path).unwrap();
        assert!(
            answer.is_some(),
            "a rejected request still needs a wire reply"
        );
        let answer = mailbox
            .collect(
                path.file_name().unwrap().to_str().unwrap(),
                Some("client-id"),
                Instant::now(),
                TIMEOUT,
            )
            .unwrap();
        assert!(matches!(
            answer.result,
            ReplyBody::Error {
                code: ErrorCode::InvalidRequest,
                ..
            }
        ));
    }

    #[test]
    fn held_publisher_lock_does_not_stop_draining() {
        let fixture = Fixture::new();
        let mailbox = open(&fixture);
        mailbox
            .submit(&encode(&frame("ready")).unwrap(), Instant::now(), TIMEOUT)
            .unwrap();
        let lock = lock_file(&fixture.0.join("publish.lock")).unwrap();
        assert!(try_lock(&lock).unwrap());
        let mut engine = mailbox.engine().unwrap();
        assert!(
            engine.take().unwrap().is_some(),
            "queued request must be drained while publishing is stalled"
        );
    }

    #[test]
    fn rejects_bad_request_files_and_keeps_draining() {
        let fixture = Fixture::new();
        let mailbox = open(&fixture);
        let mut engine = mailbox.engine().unwrap();
        let path = fixture
            .0
            .join("requests")
            .join("0123456789abcdef0123456789abcdef");
        let rejection = |engine: &mut MailboxEngine| {
            assert!(engine.take().unwrap().is_none());
            assert!(!path.exists());
            let response = mailbox
                .collect(
                    path.file_name().unwrap().to_str().unwrap(),
                    None,
                    Instant::now(),
                    TIMEOUT,
                )
                .unwrap();
            assert!(matches!(
                response.result,
                ReplyBody::Error {
                    code: ErrorCode::InvalidRequest,
                    ..
                }
            ));
        };
        File::create(&path)
            .unwrap()
            .set_len(MAX_LINE_BYTES as u64 + 1)
            .unwrap();
        rejection(&mut engine);
        fs::write(&path, b"{bad json}").unwrap();
        rejection(&mut engine);
        fs::write(&path, [0xff]).unwrap();
        rejection(&mut engine);
        fs::create_dir(&path).unwrap();
        rejection(&mut engine);
        #[cfg(target_os = "linux")]
        {
            rustix::fs::mkfifoat(rustix::fs::CWD, &path, rustix::fs::Mode::RUSR).unwrap();
            rejection(&mut engine);
        }
        mailbox
            .submit(&encode(&frame("healthy")).unwrap(), Instant::now(), TIMEOUT)
            .unwrap();
        assert!(engine.take().unwrap().is_some());
    }

    #[test]
    fn queued_requests_are_fifo_and_bounded() {
        let fixture = Fixture::new();
        let mailbox = open(&fixture);
        let mut engine = mailbox.engine().unwrap();
        for n in (0..PENDING_LIMIT).rev() {
            let bytes = encode(&frame(n.to_string())).unwrap();
            mailbox.submit(&bytes, Instant::now(), TIMEOUT).unwrap();
        }
        assert_eq!(
            mailbox.send(&frame("overflow"), None, TIMEOUT).err(),
            Some(Error::QueueFull)
        );
        for n in (0..PENDING_LIMIT).rev() {
            let request = engine.take().unwrap().unwrap();
            assert_eq!(
                Request::decode(request.request.get().as_bytes())
                    .unwrap()
                    .request_id,
                n.to_string()
            );
            engine.reply(&reply(n.to_string(), "fixture")).unwrap();
        }
        assert!(engine.take().unwrap().is_none());
    }

    #[test]
    fn publish_does_not_replace_an_existing_name() {
        let fixture = Fixture::new();
        let name = random_name().unwrap();
        let stamp = SystemTime::now();
        Stage::write(&fixture.0, b"first")
            .unwrap()
            .rename(&fixture.0.join(&name), stamp)
            .unwrap();
        assert_eq!(
            Stage::write(&fixture.0, b"second")
                .unwrap()
                .rename(&fixture.0.join(&name), stamp),
            Err(Error::Io)
        );
        assert_eq!(fs::read(fixture.0.join(name)).unwrap(), b"first");
        assert_eq!(fs::read_dir(&fixture.0).unwrap().count(), 1);
    }

    #[test]
    fn abandoned_reply_expires_at_the_age_limit() {
        struct TestClock(SystemTime, Arc<AtomicU64>);
        impl Clock for TestClock {
            fn now(&self) -> SystemTime {
                self.0 + Duration::from_secs(self.1.load(Ordering::Relaxed))
            }
        }
        let fixture = Fixture::new();
        let mailbox = open(&fixture);
        let seconds = Arc::new(AtomicU64::new(0));
        let start = SystemTime::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let mut engine = mailbox
            .engine_with_clock(TestClock(start, seconds.clone()))
            .unwrap();
        let bytes = encode(&frame("gone")).unwrap();
        let name = mailbox.submit(&bytes, Instant::now(), TIMEOUT).unwrap();
        let path = fixture.0.join("replies").join(name);
        assert!(
            Request::decode(until(|| engine.take().unwrap()).request.get().as_bytes())
                .unwrap()
                .request_id
                == "gone"
        );
        engine.reply(&reply("gone", "fixture")).unwrap();
        seconds.store(REPLY_AGE.as_secs() - 1, Ordering::Relaxed);
        engine.prune_replies().unwrap();
        assert!(path.exists());
        seconds.store(REPLY_AGE.as_secs(), Ordering::Relaxed);
        assert!(engine.take().unwrap().is_none());
        assert!(!path.exists());
    }

    #[test]
    fn opaque_protocol_requests_reach_engine_without_rewriting() {
        for (raw, code) in [
            (
                r#"{ "v": 2, "request_id": "raw", "op": "engine.info" }"#,
                ErrorCode::UnsupportedProtocol,
            ),
            (
                r#"{ "v": 1, "request_id": "raw", "op": "future.operation" }"#,
                ErrorCode::InvalidRequest,
            ),
        ] {
            let fixture = Fixture::new();
            let mailbox = open(&fixture);
            let mut engine = mailbox.engine().unwrap();
            thread::scope(|scope| {
                let client = scope.spawn(|| {
                    mailbox
                        .send(
                            &Frame {
                                grant: "fixture".into(),
                                request: serde_json::value::RawValue::from_string(raw.into())
                                    .unwrap(),
                            },
                            Some("raw"),
                            TIMEOUT,
                        )
                        .unwrap()
                });
                let incoming = until(|| engine.take().unwrap());
                assert!(incoming.request.get() == raw, "opaque request text changed");
                assert_eq!(
                    Request::decode(incoming.request.get().as_bytes()).err(),
                    Some(code)
                );
                let response = Reply {
                    v: Version,
                    request_id: "raw".into(),
                    result: ReplyBody::Error {
                        code,
                        message: "engine reply".into(),
                    },
                };
                engine.reply(&response).unwrap();
                assert!(client.join().unwrap() == response);
            });
        }
    }

    #[test]
    fn unreadable_request_is_retried_without_losing_it_or_blocking_others() {
        let fixture = Fixture::new();
        let mailbox = open(&fixture);
        let mut engine = mailbox.engine().unwrap();
        let submit = |id| {
            mailbox
                .submit(&encode(&frame(id)).unwrap(), Instant::now(), TIMEOUT)
                .unwrap()
        };
        let failed = fixture.0.join("requests").join(submit("retry"));
        submit("healthy");
        let healthy = engine
            .take_with(|path| {
                if path == failed {
                    Err(Error::Io)
                } else {
                    read_frame(path)
                }
            })
            .unwrap()
            .unwrap();
        assert!(
            Request::decode(healthy.request.get().as_bytes())
                .unwrap()
                .request_id
                == "healthy"
        );
        assert!(failed.exists());
        assert_eq!(engine.next_issue(), Some(Error::Io));
        engine.reply(&reply("healthy", "fixture")).unwrap();
        let retried = engine.take().unwrap().unwrap();
        assert!(
            Request::decode(retried.request.get().as_bytes())
                .unwrap()
                .request_id
                == "retry"
        );
    }

    #[test]
    fn undeletable_entry_is_answered_then_reported_only_once() {
        let fixture = Fixture::new();
        let mailbox = open(&fixture);
        let mut engine = mailbox.engine().unwrap();
        let path = fixture.0.join("requests").join("injected-directory");
        fs::create_dir(&path).unwrap();
        fs::write(path.join("child"), b"untouched").unwrap();
        assert!(engine.take().unwrap().is_none());
        assert_eq!(engine.next_issue(), Some(Error::CleanupFailed));
        let rejection = read_frame::<Reply>(&fixture.0.join("replies").join("injected-directory"))
            .unwrap()
            .unwrap();
        assert!(matches!(
            rejection.result,
            ReplyBody::Error {
                code: ErrorCode::InvalidRequest,
                ..
            }
        ));
        mailbox
            .submit(&encode(&frame("healthy")).unwrap(), Instant::now(), TIMEOUT)
            .unwrap();
        assert!(engine.take().unwrap().is_some());
        engine.reply(&reply("healthy", "fixture")).unwrap();
        assert!(engine.take().unwrap().is_none());
        assert_eq!(engine.next_issue(), None);
        assert!(path.join("child").exists());
    }

    #[cfg(windows)]
    #[test]
    fn answered_request_retries_retirement_and_client_collects() {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};

        let fixture = Fixture::new();
        let mailbox = open(&fixture);
        let mut engine = mailbox.engine().unwrap();
        let name = mailbox
            .submit(
                &encode(&frame("retry-retire")).unwrap(),
                Instant::now(),
                TIMEOUT,
            )
            .unwrap();
        assert!(engine.take().unwrap().is_some());
        let request = fixture.0.join("requests").join(&name);
        let pin = fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&request)
            .unwrap();
        let reply = reply("retry-retire", "fixture");
        engine.reply(&reply).unwrap();
        assert!(request.exists(), "the first retirement must fail");
        assert_eq!(engine.next_issue(), Some(Error::CleanupFailed));
        drop(pin);
        assert!(
            engine.take().unwrap().is_none(),
            "do not dispatch an answered request again"
        );
        assert!(!request.exists(), "the next pass must retry retirement");
        assert!(
            mailbox
                .collect(&name, Some("retry-retire"), Instant::now(), TIMEOUT)
                .unwrap()
                == reply
        );
    }

    #[test]
    fn distinct_notices_survive_repeated_io_failures() {
        let fixture = Fixture::new();
        let mailbox = open(&fixture);
        let mut engine = mailbox.engine().unwrap();
        for _ in 0..PENDING_LIMIT * 2 {
            engine.notice(Error::Io);
        }
        engine.notice(Error::DirectoryFlushFailed);
        assert_eq!(engine.next_issue(), Some(Error::Io));
        assert_eq!(engine.next_issue(), Some(Error::DirectoryFlushFailed));
        assert_eq!(engine.next_issue(), None);
    }

    #[test]
    fn failed_reply_redelivers_after_backoff_without_releasing_receiver() {
        let fixture = Fixture::new();
        let mailbox = open(&fixture);
        struct RetryClock(Instant, Arc<AtomicU64>);
        impl Clock for RetryClock {
            fn now(&self) -> SystemTime {
                SystemTime::now()
            }
            fn monotonic(&self) -> Instant {
                self.0 + Duration::from_millis(self.1.load(Ordering::Relaxed))
            }
        }
        let millis = Arc::new(AtomicU64::new(0));
        let mut engine = mailbox
            .engine_with_clock(RetryClock(Instant::now(), millis.clone()))
            .unwrap();
        let submit = |id| {
            mailbox
                .submit(&encode(&frame(id)).unwrap(), Instant::now(), TIMEOUT)
                .unwrap()
        };
        let first = submit("retry");
        let retry = reply("retry", "fixture");
        let request = fixture.0.join("requests").join(&first);
        let id = |frame: Frame| {
            Request::decode(frame.request.get().as_bytes())
                .unwrap()
                .request_id
        };
        assert_eq!(id(engine.take().unwrap().unwrap()), "retry");
        for _ in 0..2 {
            // Force a pre-publication failure, without creating a competing reply file.
            let large = reply("retry", &"x".repeat(MAX_LINE_BYTES));
            assert_eq!(engine.reply(&large), Err(Error::FrameTooLarge));
            assert!(request.is_file());
            assert!(matches!(mailbox.engine(), Err(Error::EngineAlreadyRunning)));
            submit("other");
            assert_eq!(id(engine.take().unwrap().unwrap()), "other");
            engine.reply(&reply("other", "fixture")).unwrap();
            millis.fetch_add(49, Ordering::Relaxed);
            assert!(engine.take().unwrap().is_none());
            millis.fetch_add(1, Ordering::Relaxed);
            assert_eq!(id(engine.take().unwrap().unwrap()), "retry");
        }
        engine.reply(&retry).unwrap();
        assert_eq!(
            mailbox
                .collect(&first, Some("retry"), Instant::now(), TIMEOUT)
                .unwrap(),
            retry
        );
    }

    #[test]
    fn published_reply_survives_post_rename_flush_failure() {
        let fixture = Fixture::new();
        let mailbox = open(&fixture);
        let mut engine = mailbox.engine().unwrap();
        let name = mailbox
            .submit(&encode(&frame("flush")).unwrap(), Instant::now(), TIMEOUT)
            .unwrap();
        assert!(engine.take().unwrap().is_some());
        let answer = reply("flush", "fixture");
        engine
            .reply_with(&answer, |_| Err(io::ErrorKind::Other.into()))
            .unwrap();
        assert_eq!(engine.next_issue(), Some(Error::DirectoryFlushFailed));
        assert!(fixture.0.join("requests").join(&name).exists());
        assert!(
            engine.take().unwrap().is_none(),
            "recover the reply without dispatching again"
        );
        assert!(
            mailbox
                .collect(&name, Some("flush"), Instant::now(), TIMEOUT)
                .unwrap()
                == answer
        );
        assert!(engine.take().unwrap().is_none());
    }

    #[test]
    fn read_stops_at_limit_after_file_grows() {
        let fixture = Fixture::new();
        let path = fixture.0.join("growth");
        fs::write(&path, b"{}").unwrap();
        let mut bytes = Vec::new();
        let result = read_frame_into::<Frame>(&path, &mut bytes, || {
            fs::OpenOptions::new()
                .write(true)
                .open(&path)
                .unwrap()
                .set_len(MAX_LINE_BYTES as u64 + 1024)
                .unwrap();
        });
        assert_eq!(result.err(), Some(Error::FrameTooLarge));
        assert_eq!(bytes.len(), MAX_LINE_BYTES);
    }

    #[test]
    fn outgoing_limit_includes_grant_and_envelope() {
        let mut frame = frame("large");
        frame.grant = "x".repeat(MAX_LINE_BYTES);
        assert_eq!(encode(&frame).err(), Some(Error::FrameTooLarge));
    }
}
