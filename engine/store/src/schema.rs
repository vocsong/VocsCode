use std::{
    fs::File,
    io::{self, Read},
    path::Path,
};

use rusqlite::Connection;

use crate::{Error, Result};

pub(super) const APP_ID: i64 = 0x564F4353; // VOCS
pub(super) const STEPS: &[&str] = &[include_str!("schema-v1.sql")];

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
pub(super) fn inspect_header(path: &Path) -> Result<()> {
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
    if field(60) > STEPS.len() as i64 {
        return Err(Error::NewerSchema(field(60)));
    }
    Ok(())
}

pub(super) fn inspect(db: &Connection, fresh: bool) -> Result<usize> {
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
    if version > STEPS.len() as i64 {
        return Err(Error::NewerSchema(version));
    }
    if version != 1 {
        return Err(Error::UnknownSchema);
    }
    // Implicit uniqueness indexes have no SQL. Inventory all other objects, including temp-free views/triggers.
    let mut stmt = db.prepare(
        "SELECT type, name FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name",
    )?;
    let mut rows = stmt.query([])?;
    for (kind, name) in [
        ("index", "approvals_pending"),
        ("index", "attempts_reconciled"),
        ("index", "sessions_in_flight"),
        ("table", "approvals"),
        ("table", "attempts"),
        ("table", "events"),
        ("table", "grants"),
        ("table", "operations"),
        ("table", "sessions"),
        ("table", "workspaces"),
    ] {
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
    Ok(version as usize)
}

pub(super) fn migrate(
    tx: &rusqlite::Transaction<'_>,
    version: usize,
    steps: &[&str],
) -> Result<()> {
    if version == 0 {
        tx.pragma_update(None, "application_id", APP_ID)?;
    }
    for (index, sql) in steps.iter().enumerate().skip(version) {
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", (index + 1) as i64)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migrations_record_version_in_order_and_rollback_as_one_unit() {
        let mut db = Connection::open_in_memory().unwrap();
        let steps = [
            "CREATE TABLE facts (value TEXT)",
            "INSERT INTO facts VALUES ('second')",
        ];
        {
            let tx = db.transaction().unwrap();
            migrate(&tx, 0, &steps).unwrap();
            tx.commit().unwrap();
        }
        let version = |db: &Connection| {
            db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(version(&db), 2, "both steps must be recorded");
        let extended = [
            steps[0],
            steps[1],
            "ALTER TABLE facts ADD COLUMN extra TEXT",
            "INSERT INTO missing VALUES ('fail')",
        ];
        {
            let tx = db.transaction().unwrap();
            assert!(migrate(&tx, 2, &extended).is_err());
        }
        assert_eq!(version(&db), 2);
        assert!(db.prepare("SELECT extra FROM facts").is_err());
        assert_eq!(
            db.query_row("SELECT value FROM facts", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "second"
        );
    }
}
