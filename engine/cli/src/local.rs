use std::fmt::Write as _;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde_json::{Value, json};
use vocs_engine_core::{ClientId, IdKind, Ids};
use vocs_engine_store::{Credentials, Store};
use vocs_engine_transport::{FileMailbox, PrivateDir};

use crate::{Failure, Result};

pub const DATABASE: &str = "engine.sqlite3";

pub fn now_ms() -> u64 {
    u64::try_from(
        SystemTime::UNIX_EPOCH
            .elapsed()
            .unwrap_or_default()
            .as_millis(),
    )
    .unwrap_or(u64::MAX)
}

pub fn random() -> Result<String> {
    let mut bytes = [0; 24];
    getrandom::fill(&mut bytes).map_err(|_| Failure::unavailable("system entropy unavailable"))?;
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(text, "{byte:02x}").expect("writing to a String is infallible");
    }
    Ok(text)
}

pub struct IdSource;
impl Ids for IdSource {
    fn next(&mut self, kind: IdKind) -> String {
        let prefix = match kind {
            IdKind::Session => "s",
            IdKind::Operation => "op",
            IdKind::Attempt => "r",
            IdKind::Approval => "a",
        };
        // The reducer needs infallible IDs. Fail closed rather than using weak entropy.
        let nonce = random().unwrap_or_else(|_| {
            eprintln!("vocs-engine: system entropy unavailable");
            std::process::exit(3);
        });
        format!("{prefix}_{nonce}")
    }
}

pub struct Grant {
    client: ClientId,
    token: String,
}

impl Grant {
    pub fn issue(client: &str) -> Result<Self> {
        if !valid_client(client) {
            return Err(Failure::usage("invalid client ID"));
        }
        Ok(Self {
            client: client.into(),
            token: format!("{client}:{}", random()?),
        })
    }

    // The token is opaque to clients. The prefix selects a principal; only the complete
    // token and the store's scope lookup confer authority, never the prefix by itself.
    pub fn from_token(token: String) -> Option<Self> {
        let (client, secret) = token.split_once(':')?;
        if !valid_client(client) || !nonce(secret) {
            return None;
        }
        Some(Self {
            client: client.into(),
            token,
        })
    }

    pub fn read(path: &Path) -> Result<Self> {
        let invalid = || Failure::usage("invalid grant file");
        let mut value = read_json(path, 4096).map_err(|_| invalid())?;
        let fields = value.as_object_mut().ok_or_else(invalid)?;
        let Some(Value::String(token)) = fields.remove("token") else {
            return Err(invalid());
        };
        let grant = Self::from_token(token).ok_or_else(invalid)?;
        if fields.len() != 1
            || fields.get("client_id").and_then(Value::as_str) != Some(grant.client.as_str())
        {
            return Err(invalid());
        }
        Ok(grant)
    }

    pub fn auth(&self) -> Credentials<'_> {
        Credentials {
            client: &self.client,
            token: &self.token,
        }
    }

    pub fn json(&self) -> Value {
        json!({"client_id":self.client.as_str(),"token":self.token})
    }
}

fn valid_client(client: &str) -> bool {
    !client.is_empty()
        && client.len() <= 128
        && client
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn nonce(value: &str) -> bool {
    value.len() == 48
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn read_json(path: &Path, limit: u64) -> io::Result<Value> {
    let mut bytes = Vec::new();
    File::open(path)?.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(io::ErrorKind::FileTooLarge.into());
    }
    serde_json::from_slice(&bytes).map_err(io::Error::other)
}

pub fn workspace(path: &str) -> Option<String> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return None;
    }
    let canonical = fs::canonicalize(path).ok()?;
    // A Job never writes into the desktop app's profile.
    if !canonical.is_dir() || inside_desktop_profile(&canonical) {
        return None;
    }
    canonical.to_str().map(str::to_owned)
}

/// Profile directories the Vocs Code desktop app owns. The engine never keeps its state inside one,
/// so a pilot operation cannot write desktop data (spec decision D01, section 4 item 3).
fn desktop_profiles() -> Vec<PathBuf> {
    let var = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty());
    let app_data = if cfg!(windows) {
        var("APPDATA").map(PathBuf::from)
    } else if cfg!(target_os = "macos") {
        var("HOME").map(|home| {
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
        })
    } else {
        var("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| var("HOME").map(|home| PathBuf::from(home).join(".config")))
    };
    let mut profiles: Vec<PathBuf> = app_data
        .map(|root| {
            ["Vocs Code", "Vocs Code (Dev)"]
                .map(|name| root.join(name))
                .to_vec()
        })
        .unwrap_or_default();
    profiles.extend(var("VOCS_CODE_USER_DATA").map(PathBuf::from));
    profiles
}

/// A path comparable across links, 8.3 names, verbatim prefixes and (on Windows) letter case: the
/// longest existing ancestor is resolved and the rest is appended unchanged.
fn comparable(path: &Path) -> Option<String> {
    let absolute = std::path::absolute(path).ok()?;
    let mut existing = absolute.as_path();
    let mut rest = Vec::new();
    let mut resolved = loop {
        if let Ok(real) = fs::canonicalize(existing) {
            break real;
        }
        match (existing.parent(), existing.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_owned());
                existing = parent;
            }
            _ => {
                rest.clear();
                break absolute.clone();
            }
        }
    };
    for name in rest.iter().rev() {
        resolved.push(name);
    }
    let text = resolved.to_str()?;
    let text = text.strip_prefix(r"\\?\").unwrap_or(text);
    Some(if cfg!(windows) {
        text.replace('/', "\\").to_lowercase()
    } else {
        text.to_owned()
    })
}

fn inside_desktop_profile(path: &Path) -> bool {
    let Some(path) = comparable(path) else {
        return true; // fail closed: a path we cannot compare is not accepted
    };
    let separator = std::path::MAIN_SEPARATOR;
    desktop_profiles()
        .iter()
        .filter_map(|root| comparable(root))
        .any(|root| {
            let root = root.trim_end_matches(separator);
            path == root || path.starts_with(&format!("{root}{separator}"))
        })
}

pub fn mailbox(path: &Path, create: bool) -> Result<(PathBuf, FileMailbox)> {
    let path =
        std::path::absolute(path).map_err(|_| Failure::unavailable("invalid state directory"))?;
    if inside_desktop_profile(&path) {
        return Err(Failure::usage(
            "state directory is inside a Vocs Code desktop profile; choose a separate directory",
        ));
    }
    let private = (if create {
        PrivateDir::create(&path)
    } else {
        PrivateDir::open(&path)
    })
    .map_err(|error| Failure::unavailable(format!("state directory rejected: {error}")))?;
    let path = private.path().to_owned();
    let mailbox = FileMailbox::open(private).map_err(Failure::transport)?;
    Ok((path, mailbox))
}

pub fn store(root: &Path) -> Result<Store> {
    let path = root.join(DATABASE);
    if !fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_file()) {
        return Err(Failure::unavailable(
            "state store is missing or not a regular file; run init first",
        ));
    }
    Store::open(path, Default::default(), &mut now_ms).map_err(Failure::store)
}

/// Names a particular serve invocation, so a stop left over from a crash is inert.
pub struct RunMarker {
    active: PathBuf,
    stop: PathBuf,
}

impl RunMarker {
    pub fn publish(root: &Path) -> Result<Self> {
        let id = random()?;
        let active = root.join("serving");
        let staged = root.join(format!("serving-{id}.tmp"));
        let stop = root.join(format!("stop-{id}"));
        fs::write(&staged, &id)
            .and_then(|()| fs::rename(&staged, &active))
            .map_err(|_| {
                let _ = fs::remove_file(&staged);
                Failure::unavailable("could not publish engine readiness")
            })?;
        Ok(Self { active, stop })
    }

    pub fn stopping(&self) -> bool {
        self.stop.is_file()
    }

    pub fn ask_to_stop(root: &Path, mailbox: &FileMailbox) -> Result<()> {
        if !matches!(
            mailbox.engine(),
            Err(vocs_engine_transport::Error::EngineAlreadyRunning)
        ) {
            return Err(Failure::unavailable("engine is not running"));
        }
        let mut id = String::new();
        File::open(root.join("serving"))
            .and_then(|file| file.take(49).read_to_string(&mut id))
            .map_err(|_| Failure::unavailable("engine is not ready"))?;
        if !nonce(&id) {
            return Err(Failure::unavailable("invalid engine readiness marker"));
        }
        match File::create_new(root.join(format!("stop-{id}"))) {
            Ok(_) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
            Err(_) => Err(Failure::unavailable("could not request engine stop")),
        }
    }
}

impl Drop for RunMarker {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.active);
        let _ = fs::remove_file(&self.stop);
    }
}
