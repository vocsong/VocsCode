use std::{
    fs::File,
    io::{self, Read},
    path::Path,
};

use rusqlite::Connection;

use crate::{Error, Result};

pub(super) const APP_ID: i64 = 0x564F4353; // VOCS
pub(super) struct Migration {
    pub sql: &'static str,
    // Complete, sorted inventory after this step, including explicit indexes.
    pub objects: &'static [(&'static str, &'static str)],
}

pub(super) const V1: Migration = Migration {
    sql: include_str!("schema-v1.sql"),
    objects: &[
        ("index", "approvals_pending"),
        ("index", "attempts_reconciled"),
        ("index", "sessions_in_flight"),
        ("index", "sessions_live_writer"),
        ("table", "approvals"),
        ("table", "attempts"),
        ("table", "events"),
        ("table", "grants"),
        ("table", "operations"),
        ("table", "sessions"),
        ("table", "workspaces"),
    ],
};
const STEPS: &[Migration] = &[
    V1,
    Migration {
        sql: "ALTER TABLE sessions ADD COLUMN route TEXT NOT NULL DEFAULT 'pi:offline'",
        objects: V1.objects,
    },
];

#[cfg(test)]
thread_local! {
    pub(super) static TEST_STEPS: std::cell::Cell<&'static [Migration]> = const { std::cell::Cell::new(STEPS) };
}

pub(super) fn steps() -> &'static [Migration] {
    #[cfg(test)]
    return TEST_STEPS.get();
    #[cfg(not(test))]
    STEPS
}

// On Unix, closing a non-SQLite fd for the same inode can release process-wide SQLite
// locks. Reject same-process aliases before inspecting the header through a separate fd.
#[cfg(unix)]
pub(super) struct HeaderGuard((u64, u64));
#[cfg(unix)]
static OWNERS: std::sync::Mutex<std::collections::BTreeSet<(u64, u64)>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());

#[cfg(unix)]
impl HeaderGuard {
    pub(super) fn claim(metadata: &std::fs::Metadata) -> Result<Self> {
        use std::os::unix::fs::MetadataExt;
        let key = (metadata.dev(), metadata.ino());
        if !OWNERS.lock().expect("owner registry").insert(key) {
            return Err(Error::InUse);
        }
        Ok(Self(key))
    }
}

#[cfg(unix)]
impl Drop for HeaderGuard {
    fn drop(&mut self) {
        OWNERS.lock().expect("owner registry").remove(&self.0);
    }
}

// Reject foreign headers before SQLite can perform hot-journal recovery on them.
pub(super) fn inspect_header(path: &Path, newest: usize) -> Result<()> {
    let mut header = [0; 100];
    File::open(path)
        .and_then(|mut file| file.read_exact(&mut header))
        .map_err(|error| {
            if error.kind() == io::ErrorKind::UnexpectedEof {
                Error::MalformedDatabase
            } else {
                Error::Io(error)
            }
        })?;
    if &header[..16] != b"SQLite format 3\0" {
        return Err(Error::MalformedDatabase);
    }
    let field = |offset| {
        i64::from(i32::from_be_bytes(
            header[offset..][..4].try_into().expect("four header bytes"),
        ))
    };
    if field(68) != APP_ID {
        return Err(Error::ForeignDatabase);
    }
    // SQLite can checkpoint WAL when the last connection closes, even on a rejected open.
    if header[18..20] != [1, 1] {
        return Err(Error::ForeignDatabase);
    }
    if field(60) > newest as i64 {
        return Err(Error::NewerSchema(field(60)));
    }
    Ok(())
}

pub(super) fn inspect(db: &Connection, fresh: bool, steps: &[Migration]) -> Result<usize> {
    let app: i64 = db.pragma_query_value(None, "application_id", |r| r.get(0))?;
    let version: i64 = db.pragma_query_value(None, "user_version", |r| r.get(0))?;
    if fresh && app == 0 && version == 0 {
        let has_schema: bool =
            db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema)", [], |row| {
                row.get(0)
            })?;
        if !has_schema {
            return Ok(0);
        }
    }
    if app != APP_ID {
        return Err(Error::ForeignDatabase);
    }
    if version > steps.len() as i64 {
        return Err(Error::NewerSchema(version));
    }
    if version < 1 {
        return Err(Error::UnknownSchema);
    }
    let version = version as usize;
    validate_objects(db, &steps[version - 1])?;
    Ok(version)
}

pub(super) fn validate_objects(db: &Connection, migration: &Migration) -> Result<()> {
    // Implicit uniqueness indexes have no SQL. Inventory all other objects, including temp-free views/triggers.
    let mut stmt = db.prepare(
        "SELECT type, name FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name",
    )?;
    let mut rows = stmt.query([])?;
    for &(kind, name) in migration.objects {
        let Some(row) = rows.next()? else {
            return Err(Error::UnknownSchema);
        };
        if row.get_ref(0)?.as_str().ok() != Some(kind)
            || row.get_ref(1)?.as_str().ok() != Some(name)
        {
            return Err(Error::UnknownSchema);
        }
    }
    if rows.next()?.is_some() {
        return Err(Error::UnknownSchema);
    }
    Ok(())
}

pub(super) fn migrate(
    tx: &rusqlite::Transaction<'_>,
    version: usize,
    steps: &[Migration],
) -> Result<()> {
    if version == 0 {
        tx.pragma_update(None, "application_id", APP_ID)?;
    }
    for (index, step) in steps.iter().enumerate().skip(version) {
        tx.execute_batch(step.sql)?;
        tx.pragma_update(None, "user_version", (index + 1) as i64)?;
    }
    Ok(())
}
