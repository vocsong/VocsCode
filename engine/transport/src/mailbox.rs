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
use vocs_engine_protocol::{MAX_LINE_BYTES, Reply};

#[cfg(target_os = "linux")]
use crate::linux as platform;
#[cfg(windows)]
use crate::windows as platform;
use crate::{ClientTransport, EngineTransport, Error, Frame, PrivateDir};

const PENDING_LIMIT: usize = 64;
const REPLY_AGE: Duration = Duration::from_secs(60);
const WAIT_INTERVAL: Duration = Duration::from_millis(10);

pub trait Clock: Send + Sync {
    fn now(&self) -> SystemTime;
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
        clear_staging(self.dirs.replies.path())?;
        clear_retired(self.dirs.requests.path())?;
        Ok(MailboxEngine {
            mailbox: self.clone(),
            pending: None,
            clock: Box::new(clock),
            _lock: lock,
        })
    }

    fn submit(&self, bytes: &[u8], start: Instant, timeout: Duration) -> Result<String, Error> {
        let lock = lock_file(&self.dirs.root.path().join("publish.lock"))?;
        while !try_lock(&lock)? {
            wait(start, timeout)?;
        }
        if start.elapsed() >= timeout {
            return Err(Error::TimedOut);
        }
        let dir = self.dirs.requests.path();
        clear_staging(dir)?;
        let mut count = 0;
        let mut modified = None;
        for entry in fs::read_dir(dir).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            if retired(&entry.path()) {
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
        let name = random_name()?;
        if stat(&self.dirs.replies.path().join(&name))?.is_some() {
            return Err(Error::Io);
        }
        publish(dir, &name, bytes, stamp)?;
        Ok(name)
    }
}

impl ClientTransport for FileMailbox {
    fn send(&self, frame: &Frame, timeout: Duration) -> Result<Reply, Error> {
        let start = Instant::now();
        let bytes = encode(frame)?;
        let name = self.submit(&bytes, start, timeout)?;
        let request = self.dirs.requests.path().join(&name);
        let reply_path = self.dirs.replies.path().join(name);
        loop {
            if start.elapsed() >= timeout {
                return Err(Error::TimedOut);
            }
            // Wait for the request to be retired before collecting the reply. If the
            // engine crashed just after publication, its successor can retire it.
            if stat(&request)?.is_none() {
                let reply = match read_frame::<Reply>(&reply_path) {
                    Ok(Some(reply)) => Some(Ok(reply)),
                    Ok(None) => None,
                    Err(error) => Some(Err(error)),
                };
                if let Some(result) = reply {
                    discard(&reply_path)?;
                    let reply = result?;
                    return if reply.request_id == frame.request.request_id {
                        Ok(reply)
                    } else {
                        Err(Error::ReplyMismatch)
                    };
                }
            }
            wait(start, timeout)?;
        }
    }
}

pub struct MailboxEngine {
    mailbox: FileMailbox,
    pending: Option<Pending>,
    clock: Box<dyn Clock>,
    _lock: File,
}

struct Pending {
    name: String,
    request_id: String,
    published: bool,
}

impl MailboxEngine {
    /// Also called on an idle `take`. Call periodically even while other engine work is active.
    pub fn prune_replies(&self) -> Result<(), Error> {
        let now = self.clock.now();
        let dirs = &self.mailbox.dirs;
        for entry in fs::read_dir(dirs.replies.path()).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            let Some(meta) = entry_metadata(&entry)? else {
                continue;
            };
            if now
                .duration_since(meta.modified().map_err(io_error)?)
                .is_ok_and(|age| age >= REPLY_AGE)
                && stat(&dirs.requests.path().join(entry.file_name()))?.is_none()
            {
                discard(&entry.path())?;
            }
        }
        Ok(())
    }
}

impl EngineTransport for MailboxEngine {
    fn take(&mut self) -> Result<Option<Frame>, Error> {
        if self.pending.is_some() {
            return Err(Error::RequestInFlight);
        }
        let dirs = &self.mailbox.dirs;
        // Coordinate the queue snapshot with publication, without waiting for a publisher.
        let lock = lock_file(&dirs.root.path().join("publish.lock"))?;
        if !try_lock(&lock)? {
            self.prune_replies()?;
            return Ok(None);
        }
        let mut entries = Vec::new();
        for entry in fs::read_dir(dirs.requests.path()).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            let path = entry.path();
            if staging(&path) || retired(&path) {
                continue;
            }
            if let Some(meta) = entry_metadata(&entry)? {
                entries.push((meta.modified().map_err(io_error)?, entry.file_name(), path));
            }
        }
        drop(lock);
        entries.sort_unstable();
        for (_, filename, path) in entries {
            let Some(name) = mailbox_name(&filename) else {
                let _ = discard(&path);
                return Err(Error::InvalidFrameName);
            };
            if stat(&dirs.replies.path().join(name))?.is_some() {
                // A previous engine published the reply but did not retire the request.
                retire(&path)?;
                continue;
            }
            self.prune_replies()?;
            let frame = match read_frame::<Frame>(&path) {
                Ok(Some(frame)) => frame,
                Ok(None) => continue,
                Err(error) => {
                    let _ = discard(&path);
                    return Err(error);
                }
            };
            self.pending = Some(Pending {
                name: name.into(),
                request_id: frame.request.request_id.clone(),
                published: false,
            });
            return Ok(Some(frame));
        }
        self.prune_replies()?;
        Ok(None)
    }

    fn reply(&mut self, reply: &Reply) -> Result<(), Error> {
        let pending = self.pending.as_mut().ok_or(Error::NoRequestInFlight)?;
        if pending.request_id != reply.request_id {
            return Err(Error::ReplyMismatch);
        }
        let dirs = &self.mailbox.dirs;
        if !pending.published {
            let bytes = encode(reply)?;
            publish(dirs.replies.path(), &pending.name, &bytes, self.clock.now())?;
            pending.published = true;
        }
        retire(&dirs.requests.path().join(&pending.name))?;
        self.pending = None;
        Ok(())
    }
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

fn clear_staging(dir: &Path) -> Result<(), Error> {
    for entry in fs::read_dir(dir).map_err(io_error)? {
        let path = entry.map_err(io_error)?.path();
        if staging(&path) {
            discard(&path)?;
        }
    }
    Ok(())
}

fn retired(path: &Path) -> bool {
    path.extension() == Some(OsStr::new("retired"))
        && path.file_stem().and_then(mailbox_name).is_some()
}

fn clear_retired(dir: &Path) -> Result<(), Error> {
    for entry in fs::read_dir(dir).map_err(io_error)? {
        let path = entry.map_err(io_error)?.path();
        if retired(&path) {
            discard(&path)?;
        }
    }
    Ok(())
}

fn retire(path: &Path) -> Result<(), Error> {
    #[cfg(windows)]
    {
        // A polling client must see either a live request or a missing name,
        // never Windows' transient access-denied state during deletion.
        let retired = path.with_extension("retired");
        match platform::publish(path, &retired) {
            Ok(()) => discard(&retired),
            Err(e) if e.kind() == io::ErrorKind::NotFound => discard(&retired),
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

fn publish(dir: &Path, name: &str, bytes: &[u8], stamp: SystemTime) -> Result<(), Error> {
    let temporary: PathBuf = dir.join(format!("{name}.tmp"));
    let mut file = platform::create_file(&temporary).map_err(io_error)?;
    let result = (|| {
        file.write_all(bytes)?;
        file.set_times(FileTimes::new().set_modified(stamp))?;
        file.sync_all()?;
        drop(file);
        platform::publish(&temporary, &dir.join(name))
    })();
    if result.is_err() {
        let _ = discard(&temporary);
    }
    result.map_err(io_error)
}

fn read_frame<T: DeserializeOwned>(path: &Path) -> Result<Option<T>, Error> {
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
    let mut bytes = Vec::with_capacity(size);
    (&file)
        .take(MAX_LINE_BYTES as u64)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    if bytes.len() != frame_size(&file.metadata().map_err(io_error)?)? {
        return Err(Error::MalformedFrame);
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| Error::NonUtf8Frame)?;
    let line = text.strip_suffix('\n').unwrap_or(text);
    if line.contains('\n') {
        return Err(Error::MalformedFrame);
    }
    serde_json::from_str(line)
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

    fn open(fixture: &Fixture) -> FileMailbox {
        FileMailbox::open(PrivateDir::open(&fixture.0).unwrap()).unwrap()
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
        File::create(&path)
            .unwrap()
            .set_len(MAX_LINE_BYTES as u64 + 1)
            .unwrap();
        assert_eq!(engine.take().err(), Some(Error::FrameTooLarge));
        fs::write(&path, b"{bad json}").unwrap();
        assert_eq!(engine.take().err(), Some(Error::MalformedFrame));
        fs::write(&path, [0xff]).unwrap();
        assert_eq!(engine.take().err(), Some(Error::NonUtf8Frame));
        fs::create_dir(&path).unwrap();
        assert_eq!(engine.take().err(), Some(Error::NonRegularFrame));
        #[cfg(target_os = "linux")]
        {
            rustix::fs::mkfifoat(rustix::fs::CWD, &path, rustix::fs::Mode::RUSR).unwrap();
            assert_eq!(engine.take().err(), Some(Error::NonRegularFrame));
        }
        assert!(!path.exists());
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
            mailbox.send(&frame("overflow"), TIMEOUT).err(),
            Some(Error::QueueFull)
        );
        for n in (0..PENDING_LIMIT).rev() {
            let request = engine.take().unwrap().unwrap();
            assert_eq!(request.request.request_id, n.to_string());
            engine.reply(&reply(n.to_string(), "fixture")).unwrap();
        }
        assert!(engine.take().unwrap().is_none());
    }

    #[test]
    fn publish_does_not_replace_an_existing_name() {
        let fixture = Fixture::new();
        let name = random_name().unwrap();
        let stamp = SystemTime::now();
        publish(&fixture.0, &name, b"first", stamp).unwrap();
        assert_eq!(publish(&fixture.0, &name, b"second", stamp), Err(Error::Io));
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
        assert!(until(|| engine.take().unwrap()).request.request_id == "gone");
        engine.reply(&reply("gone", "fixture")).unwrap();
        seconds.store(REPLY_AGE.as_secs() - 1, Ordering::Relaxed);
        engine.prune_replies().unwrap();
        assert!(path.exists());
        seconds.store(REPLY_AGE.as_secs(), Ordering::Relaxed);
        assert!(engine.take().unwrap().is_none());
        assert!(!path.exists());
    }

    #[test]
    fn outgoing_limit_includes_grant_and_envelope() {
        let mut frame = frame("large");
        frame.grant = "x".repeat(MAX_LINE_BYTES);
        assert_eq!(encode(&frame).err(), Some(Error::FrameTooLarge));
    }
}
