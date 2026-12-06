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
    } else if (owner != 0 && owner != current)
        || (metadata.mode() & 0o022 != 0 && metadata.mode() & 0o1000 == 0)
    {
        // Under a trusted sticky parent, only the trusted owner of the next component
        // (checked on the next iteration) can replace it.
        return Err(NotPrivate);
    }
    Ok(())
}

pub(crate) fn check_volume(path: &Path, metadata: &Metadata) -> Result<(), PrivacyError> {
    // Admit only known local filesystems with atomic RENAME_NOREPLACE support.
    match sys::statfs(path).map_err(|_| PrivacyUnavailable)?.f_type as u32 {
        0xef53 | 0x5846_5342 => (), // ext family, XFS
        // NFS, SMB/CIFS, Coda, AFS, Ceph, 9P, and FUSE (including fuseblk and fusectl).
        0x6969 | 0x517b | 0xff53_4d42 | 0xfe53_4d42 | 0x7375_7245 | 0x5346_414f | 0x00c3_6400
        | 0x0102_1997 | 0x6573_5546 | 0x6573_5543 | 0x6573_554d => {
            return Err(NotLocal);
        }
        _ => return Err(UnsupportedFilesystem),
    }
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
