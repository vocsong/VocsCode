use std::path::{Component, Path, PathBuf};

use PrivacyError::*;

impl std::fmt::Display for PrivacyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}

impl std::error::Error for PrivacyError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrivacyError {
    Redirected,
    NotLocal,
    UnsupportedFilesystem,
    ForeignOwner,
    NotPrivate,
    PrivacyUnavailable,
}

/// An absolute state path checked without resolving away redirects.
pub struct PrivateDir {
    pub(crate) path: PathBuf,
    #[cfg(windows)]
    _pins: Vec<std::fs::File>,
}

impl PrivateDir {
    pub fn open(path: &Path) -> Result<Self, PrivacyError> {
        Self::prepare(path, false)
    }

    /// Create the final component if missing. Existing directories are checked, never repaired.
    pub fn create(path: &Path) -> Result<Self, PrivacyError> {
        Self::prepare(path, true)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn prepare(path: &Path, create: bool) -> Result<Self, PrivacyError> {
        let bytes = path.as_os_str().as_encoded_bytes();
        if bytes.starts_with(b"//") || bytes.starts_with(b"\\\\") {
            return Err(NotLocal);
        }
        if !path.is_absolute() {
            return Err(PrivacyUnavailable);
        }
        let mut components = path.components().peekable();
        let mut checked = PathBuf::new();
        #[cfg(windows)]
        let mut pins = Vec::new();
        #[cfg(windows)]
        {
            use std::path::Prefix;
            let Some(Component::Prefix(prefix)) = components.next() else {
                return Err(NotLocal);
            };
            if !matches!(prefix.kind(), Prefix::Disk(_)) {
                return Err(NotLocal);
            }
            checked.push(prefix.as_os_str());
        }
        if components.next() != Some(Component::RootDir) || components.peek().is_none() {
            return Err(PrivacyUnavailable);
        }
        checked.push(std::path::MAIN_SEPARATOR_STR);
        #[cfg(windows)]
        let mut parent = {
            crate::windows::check_drive(&checked)?;
            let (pin, rights) = crate::windows::pin_dir(&checked, false)?;
            pins.push(pin);
            rights
        };
        #[cfg(target_os = "linux")]
        let mut parent = metadata(&checked)?;
        while let Some(component) = components.next() {
            let Component::Normal(name) = component else {
                return Err(Redirected);
            };
            #[cfg(windows)]
            {
                let bytes = name.as_encoded_bytes();
                if bytes.contains(&b':') || bytes.ends_with(b" ") || bytes.ends_with(b".") {
                    return Err(Redirected);
                }
            }
            let leaf = components.peek().is_none();
            #[cfg(target_os = "linux")]
            if leaf
                && create
                && std::fs::symlink_metadata(checked.join(name))
                    .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            {
                crate::linux::check_child(&parent, rustix::process::geteuid().as_raw())?;
                crate::linux::check_volume(&checked, &parent)?;
                crate::linux::create_dir(&checked.join(name))?;
            }
            checked.push(name);
            #[cfg(windows)]
            {
                if leaf && create {
                    parent.check_child(&crate::windows::RedirectRights::default())?;
                    crate::windows::create_dir(&checked)?;
                }
                let (pin, rights) = crate::windows::pin_dir(&checked, leaf)?;
                parent.check_child(&rights)?;
                pins.push(pin);
                parent = rights;
            }
            #[cfg(target_os = "linux")]
            {
                let metadata = metadata(&checked)?;
                crate::linux::check_dir(&metadata, leaf)?;
                use std::os::unix::fs::MetadataExt;
                crate::linux::check_child(&parent, metadata.uid())?;
                if leaf {
                    crate::linux::check_volume(&checked, &metadata)?;
                }
                parent = metadata;
            }
            #[cfg(not(any(windows, target_os = "linux")))]
            {
                let _ = (leaf, create);
                return Err(PrivacyUnavailable);
            }
        }
        Ok(Self {
            path: checked,
            #[cfg(windows)]
            _pins: pins,
        })
    }
}

#[cfg(target_os = "linux")]
fn metadata(path: &Path) -> Result<std::fs::Metadata, PrivacyError> {
    std::fs::symlink_metadata(path).map_err(|_| PrivacyUnavailable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn rejects_relaxed_directory_permissions() {
        let fixture = crate::tests::Fixture::new();
        let directory = fixture.0.join("permissions");
        drop(PrivateDir::create(&directory).expect("create owner-only directory"));
        drop(PrivateDir::open(&directory).expect("validate owner-only directory"));
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&directory, std::fs::Permissions::from_mode(0o744)).unwrap();
        }
        #[cfg(windows)]
        {
            let status = std::process::Command::new("icacls.exe")
                .arg(&directory)
                .args(["/grant", "*S-1-1-0:(RX)"])
                .output()
                .unwrap();
            assert!(status.status.success(), "could not grant Everyone access");
        }
        assert_eq!(PrivateDir::open(&directory).err(), Some(NotPrivate));
        assert_eq!(PrivateDir::create(&directory).err(), Some(NotPrivate));
    }

    #[cfg(any(windows, target_os = "linux"))]
    #[test]
    fn rejects_redirected_leaf_and_ancestor() {
        let fixture = crate::tests::Fixture::new();
        let real = fixture.0.join("real");
        let link = fixture.0.join("redirected");
        drop(PrivateDir::create(&real).unwrap());
        drop(PrivateDir::create(&real.join("state")).unwrap());
        #[cfg(target_os = "linux")]
        std::os::unix::fs::symlink(&real, &link).unwrap();
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd.exe")
                .args(["/D", "/C", "mklink", "/J"])
                .arg(&link)
                .arg(&real)
                .output()
                .unwrap();
            assert!(status.status.success(), "could not create test junction");
        }
        assert_eq!(PrivateDir::open(&link).err(), Some(Redirected));
        assert_eq!(
            PrivateDir::open(&link.join("state")).err(),
            Some(Redirected)
        );
        assert_eq!(
            PrivateDir::create(&link.join("new")).err(),
            Some(Redirected)
        );
    }

    #[cfg(windows)]
    #[test]
    fn rejects_foreign_owned_directory() {
        assert_eq!(
            PrivateDir::open(Path::new(r"C:\Windows")).err(),
            Some(ForeignOwner)
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rejects_foreign_owned_directory() {
        if rustix::process::geteuid().is_root() {
            let fixture = crate::tests::Fixture::new();
            let leaf = fixture.0.join("foreign");
            drop(PrivateDir::create(&leaf).unwrap());
            std::os::unix::fs::chown(&leaf, Some(65534), None)
                .expect("chown foreign-owner fixture");
            assert_eq!(PrivateDir::open(&leaf).err(), Some(ForeignOwner));
        } else {
            assert_eq!(
                PrivateDir::open(Path::new("/usr")).err(),
                Some(ForeignOwner)
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rejects_tmpfs_by_filesystem_type() {
        let mut random = [0; 16];
        getrandom::fill(&mut random).unwrap();
        let path = Path::new("/dev/shm").join(format!("vocs-{:032x}", u128::from_ne_bytes(random)));
        assert_eq!(PrivateDir::create(&path).err(), Some(UnsupportedFilesystem));
        assert!(!path.exists());
    }

    #[cfg(windows)]
    #[test]
    fn rejects_subst_drive_as_redirected() {
        use std::process::Command;
        struct Subst(String);
        impl Drop for Subst {
            fn drop(&mut self) {
                let cleaned = Command::new("subst.exe").args([&self.0, "/D"]).status();
                if !cleaned.is_ok_and(|status| status.success()) {
                    eprintln!("could not remove fixture SUBST drive");
                    assert!(std::thread::panicking(), "SUBST cleanup failed");
                }
            }
        }
        let fixture = crate::tests::Fixture::new();
        let drive = (b'D'..=b'Z')
            .rev()
            .find_map(|letter| {
                let drive = format!("{}:", char::from(letter));
                Command::new("subst.exe")
                    .arg(&drive)
                    .arg(&fixture.0)
                    .output()
                    .ok()
                    .filter(|output| output.status.success())
                    .map(|_| Subst(drive))
            })
            .expect("a free drive letter for SUBST fixture");
        let path = PathBuf::from(format!(r"{}\state", drive.0));
        assert_eq!(PrivateDir::create(&path).err(), Some(Redirected));
    }

    #[cfg(windows)]
    #[test]
    fn rejects_ancestor_with_add_and_delete_child_access() {
        let fixture = crate::tests::Fixture::new();
        let leaf = fixture.0.join("state");
        drop(PrivateDir::create(&leaf).unwrap());
        let status = std::process::Command::new("icacls.exe")
            .arg(&fixture.0)
            .args(["/grant", "*S-1-1-0:(AD,DC)"])
            .output()
            .unwrap();
        assert!(status.status.success());
        assert_eq!(PrivateDir::open(&leaf).err(), Some(NotPrivate));
    }

    #[test]
    fn rejects_network_style_path_before_access() {
        assert_eq!(
            PrivateDir::create(Path::new("//invalid.example/share/state")).err(),
            Some(PrivacyError::NotLocal)
        );
        assert_eq!(
            PrivateDir::create(Path::new(r"\\invalid.example\share\state")).err(),
            Some(NotLocal)
        );
    }
}
