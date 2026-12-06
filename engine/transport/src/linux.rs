use std::fs::{self, DirBuilder, File, Metadata};
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::Path;

use rustix::fs::{self as sys, Mode, OFlags, RenameFlags};
use rustix::process::geteuid;

use crate::PrivacyError::{self, *};

pub(crate) fn create_dir(path: &Path) -> Result<(), PrivacyError> {
    match DirBuilder::new().mode(0o700).create(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(_) => Err(PrivacyUnavailable),
    }
}

pub(crate) fn check_dir(metadata: &Metadata, leaf: bool) -> Result<(), PrivacyError> {
    let owner = metadata.uid();
    let current = geteuid().as_raw();
    if metadata.is_symlink() {
        return Err(Redirected);
    }
    if !metadata.is_dir() {
        return Err(PrivacyUnavailable);
    }
    if leaf {
        if owner != current {
            return Err(ForeignOwner);
        }
        if metadata.mode() & 0o077 != 0 {
            return Err(NotPrivate);
        }
    }
    Ok(())
}

pub(crate) fn check_child(parent: &Metadata, child_owner: u32) -> Result<(), PrivacyError> {
    let current = geteuid().as_raw();
    let trusted = |uid| uid == current || uid == 0;
    let mode = parent.mode();
    if !trusted(parent.uid())
        || (mode & 0o022 != 0 && (mode & 0o1000 == 0 || !trusted(child_owner)))
    {
        return Err(NotPrivate);
    }
    Ok(())
}

const EXT4_SUPER_MAGIC: u32 = 0xef53;
const XFS_SUPER_MAGIC: u32 = 0x5846_5342;
const NFS_SUPER_MAGIC: u32 = 0x6969;
const SMB_SUPER_MAGIC: u32 = 0x517b;
const CIFS_SUPER_MAGIC: u32 = 0xff53_4d42;
const SMB2_SUPER_MAGIC: u32 = 0xfe53_4d42;
const CODA_SUPER_MAGIC: u32 = 0x7375_7245;
const AFS_SUPER_MAGIC: u32 = 0x5346_414f;
const CEPH_SUPER_MAGIC: u32 = 0x00c3_6400;
const V9FS_MAGIC: u32 = 0x0102_1997;
const FUSE_SUPER_MAGIC: u32 = 0x6573_5546;
const FUSE_CTL_SUPER_MAGIC: u32 = 0x6573_5543;

fn check_filesystem(magic: u32) -> Result<(), PrivacyError> {
    match magic {
        // Admit only local filesystems qualified for atomic RENAME_NOREPLACE.
        EXT4_SUPER_MAGIC | XFS_SUPER_MAGIC => Ok(()),
        NFS_SUPER_MAGIC | SMB_SUPER_MAGIC | CIFS_SUPER_MAGIC | SMB2_SUPER_MAGIC
        | CODA_SUPER_MAGIC | AFS_SUPER_MAGIC | CEPH_SUPER_MAGIC | V9FS_MAGIC | FUSE_SUPER_MAGIC
        | FUSE_CTL_SUPER_MAGIC => Err(NotLocal),
        _ => Err(UnsupportedFilesystem),
    }
}

pub(crate) fn check_volume(path: &Path, metadata: &Metadata) -> Result<(), PrivacyError> {
    check_filesystem(sys::statfs(path).map_err(|_| PrivacyUnavailable)?.f_type as u32)?;
    let dev = metadata.dev();
    let block = format!("/sys/dev/block/{}:{}", sys::major(dev), sys::minor(dev));
    check_block(Path::new(&block), 0)
}

fn check_block(path: &Path, depth: usize) -> Result<(), PrivacyError> {
    if depth >= 16 {
        return Err(PrivacyUnavailable);
    }
    let path = fs::canonicalize(path).map_err(|_| PrivacyUnavailable)?;
    if !path.starts_with("/sys/devices") {
        return Err(PrivacyUnavailable);
    }
    // A partition inherits the status of its disk; a stacked block device must have
    // only fixed backing devices. Unknown virtual devices (including loop) fail closed.
    let disk = if path.join("partition").exists() {
        path.parent().ok_or(PrivacyUnavailable)?
    } else {
        &path
    };
    let slaves = fs::read_dir(disk.join("slaves")).map_err(|_| PrivacyUnavailable)?;
    let mut stacked = false;
    for slave in slaves {
        check_block(&slave.map_err(|_| PrivacyUnavailable)?.path(), depth + 1)?;
        stacked = true;
    }
    match fs::read_to_string(disk.join("removable"))
        .map_err(|_| PrivacyUnavailable)?
        .trim()
    {
        "1" => Err(NotLocal),
        "0" if stacked || !disk.starts_with("/sys/devices/virtual") => Ok(()),
        _ => Err(PrivacyUnavailable),
    }
}

pub(crate) fn create_file(path: &Path) -> io::Result<File> {
    sys::open(
        path,
        OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC,
        Mode::RUSR | Mode::WUSR,
    )
    .map(File::from)
    .map_err(Into::into)
}

pub(crate) fn open_file(path: &Path, write: bool) -> io::Result<File> {
    sys::open(
        path,
        OFlags::NOFOLLOW
            | OFlags::NONBLOCK
            | OFlags::CLOEXEC
            | if write { OFlags::RDWR } else { OFlags::RDONLY },
        Mode::empty(),
    )
    .map(File::from)
    .map_err(Into::into)
}

pub(crate) fn publish(from: &Path, to: &Path) -> io::Result<()> {
    sys::renameat_with(sys::CWD, from, sys::CWD, to, RenameFlags::NOREPLACE).map_err(Into::into)
}

pub(crate) fn flush_directory(dir: &Path) -> io::Result<()> {
    File::open(dir)?.sync_all()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writable_parent_requires_sticky_bit_and_a_trusted_child_owner() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = crate::tests::Fixture::new();
        let current = geteuid().as_raw();
        let foreign = if current == 65534 { 65533 } else { 65534 };
        let set_mode = |mode| {
            fs::set_permissions(&fixture.0, fs::Permissions::from_mode(mode)).unwrap();
            fs::metadata(&fixture.0).unwrap()
        };
        assert_eq!(check_child(&set_mode(0o777), current), Err(NotPrivate));
        let sticky = set_mode(0o1777);
        assert_eq!(check_child(&sticky, current), Ok(()));
        assert_eq!(check_child(&sticky, 0), Ok(()));
        assert_eq!(check_child(&sticky, foreign), Err(NotPrivate));
    }

    #[test]
    fn rejects_network_and_fuse_filesystem_types() {
        // Linux kernel statfs values, independent of the classifier constants.
        for magic in [
            0x6969,
            0x517b,
            0xff53_4d42,
            0xfe53_4d42,
            0x7375_7245,
            0x5346_414f,
            0x00c3_6400,
            0x0102_1997,
            0x6573_5546,
            0x6573_5543,
        ] {
            assert_eq!(check_filesystem(magic), Err(NotLocal), "magic {magic:#x}");
        }
    }
}
