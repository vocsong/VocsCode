#![allow(unsafe_code)]

use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::null_mut;

use windows_sys::Win32::Foundation::{INVALID_HANDLE_VALUE, LocalFree};
use windows_sys::Win32::Security::Authorization::*;
use windows_sys::Win32::Security::*;
use windows_sys::Win32::Storage::FileSystem::*;
use windows_sys::Win32::System::SystemServices::FILE_PERSISTENT_ACLS;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use crate::PrivacyError::{self, *};

const ALL_SHARES: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

fn wide(path: &Path) -> io::Result<Vec<u16>> {
    let mut units: Vec<_> = path.as_os_str().encode_wide().collect();
    if units.contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    units.push(0);
    Ok(units)
}

struct LocalAllocation(*mut c_void);
impl Drop for LocalAllocation {
    fn drop(&mut self) {
        // SAFETY: The pointer was returned by an API that transfers LocalFree ownership.
        unsafe { LocalFree(self.0) };
    }
}

fn sid_text(sid: PSID) -> Result<String, PrivacyError> {
    let mut text = null_mut();
    // SAFETY: Callers supply a SID in a live token buffer or security descriptor.
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return Err(PrivacyUnavailable);
    }
    let _allocation = LocalAllocation(text.cast());
    // SAFETY: Success returns an allocated, NUL-terminated UTF-16 string, owned by _allocation.
    let units = unsafe {
        let mut len = 0;
        while *text.add(len) != 0 {
            len += 1;
        }
        std::slice::from_raw_parts(text, len)
    };
    String::from_utf16(units).map_err(|_| PrivacyUnavailable)
}

fn current_sid() -> Result<String, PrivacyError> {
    let mut raw = null_mut();
    // SAFETY: GetCurrentProcess supplies a pseudo-handle and raw is a valid out pointer.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut raw) } == 0 {
        return Err(PrivacyUnavailable);
    }
    // SAFETY: Successful OpenProcessToken transfers a live owned handle.
    let token = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut needed = 0;
    // SAFETY: A null buffer and zero length request the required size.
    unsafe { GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut needed) };
    if (needed as usize) < size_of::<TOKEN_USER>() || needed > 4096 {
        return Err(PrivacyUnavailable);
    }
    let mut buffer = vec![0_usize; (needed as usize).div_ceil(size_of::<usize>())];
    // SAFETY: buffer is pointer-aligned and has at least needed writable bytes.
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            buffer.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(PrivacyUnavailable);
    }
    // SAFETY: TokenUser initialized a TOKEN_USER with an in-buffer SID.
    sid_text(unsafe { (*buffer.as_ptr().cast::<TOKEN_USER>()).User.Sid })
}

fn private_descriptor() -> Result<LocalAllocation, PrivacyError> {
    let sid = current_sid()?;
    let sddl: Vec<_> = format!("O:{sid}D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")
        .encode_utf16()
        .chain([0])
        .collect();
    let mut descriptor = null_mut();
    // SAFETY: sddl is NUL-terminated; descriptor is a valid out pointer.
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            null_mut(),
        )
    } == 0
    {
        return Err(PrivacyUnavailable);
    }
    Ok(LocalAllocation(descriptor))
}

fn attributes(descriptor: &LocalAllocation) -> SECURITY_ATTRIBUTES {
    SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: 0,
    }
}

pub(crate) fn create_dir(path: &Path) -> Result<(), PrivacyError> {
    let path = wide(path).map_err(|_| PrivacyUnavailable)?;
    let descriptor = private_descriptor()?;
    // SAFETY: The path and security attributes remain live for the call.
    if unsafe { CreateDirectoryW(path.as_ptr(), &attributes(&descriptor)) } == 0
        && io::Error::last_os_error().kind() != io::ErrorKind::AlreadyExists
    {
        return Err(PrivacyUnavailable);
    }
    Ok(())
}

pub(crate) fn create_file(path: &Path) -> io::Result<File> {
    let path = wide(path)?;
    let descriptor = private_descriptor().map_err(|_| io::ErrorKind::PermissionDenied)?;
    // SAFETY: The path and security attributes remain live for the call. CREATE_NEW never follows
    // an existing entry, and a successful call transfers an owned file handle.
    let raw = unsafe {
        CreateFileW(
            path.as_ptr(),
            GENERIC_READ_WRITE,
            ALL_SHARES,
            &attributes(&descriptor),
            CREATE_NEW,
            FILE_ATTRIBUTE_NORMAL,
            null_mut(),
        )
    };
    if raw == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: raw is the successful owned file handle from CreateFileW.
    Ok(unsafe { File::from_raw_handle(raw) })
}

const GENERIC_READ_WRITE: u32 =
    windows_sys::Win32::Foundation::GENERIC_READ | windows_sys::Win32::Foundation::GENERIC_WRITE;

pub(crate) fn check_drive(root: &Path) -> Result<(), PrivacyError> {
    let mut drive = wide(root).map_err(|_| PrivacyUnavailable)?;
    // SAFETY: drive is a NUL-terminated DOS root.
    match unsafe { GetDriveTypeW(drive.as_ptr()) } {
        3 => (), // DRIVE_FIXED
        0 | 1 => return Err(PrivacyUnavailable),
        _ => return Err(NotLocal),
    }
    drive[2] = 0;
    let mut target = [0_u16; 4096];
    // SAFETY: drive is now a NUL-terminated drive name; target has the advertised capacity.
    if unsafe { QueryDosDeviceW(drive.as_ptr(), target.as_mut_ptr(), target.len() as u32) } == 0 {
        return Err(PrivacyUnavailable);
    }
    let device = String::from_utf16_lossy(target.split(|&c| c == 0).next().unwrap_or_default());
    // A SUBST drive can hide ancestors from the reparse check.
    if !device
        .strip_prefix(r"\Device\HarddiskVolume")
        .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err(NotLocal);
    }
    Ok(())
}

pub(crate) fn pin_dir(path: &Path, leaf: bool) -> Result<File, PrivacyError> {
    // No delete sharing: a checked ancestor cannot be replaced while the mailbox is in use.
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES | if leaf { READ_CONTROL } else { 0 })
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|_| PrivacyUnavailable)?;
    let meta = file.metadata().map_err(|_| PrivacyUnavailable)?;
    if is_reparse(&meta) {
        return Err(Redirected);
    }
    if !meta.is_dir() {
        return Err(PrivacyUnavailable);
    }
    if leaf {
        check_volume(&file)?;
        check_privacy(&file)?;
    }
    Ok(file)
}

fn check_volume(file: &File) -> Result<(), PrivacyError> {
    let mut fs = [0_u16; 32];
    let mut flags = 0;
    // SAFETY: file is live; unused outputs are optional, and fs has the advertised capacity.
    if unsafe {
        GetVolumeInformationByHandleW(
            file.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            null_mut(),
            &mut flags,
            fs.as_mut_ptr(),
            fs.len() as u32,
        )
    } == 0
    {
        return Err(PrivacyUnavailable);
    }
    let name = String::from_utf16_lossy(fs.split(|&c| c == 0).next().unwrap_or_default());
    if flags & FILE_PERSISTENT_ACLS == 0 || !matches!(name.as_str(), "NTFS" | "ReFS") {
        return Err(PrivacyUnavailable);
    }
    Ok(())
}

fn check_privacy(file: &File) -> Result<(), PrivacyError> {
    let (mut owner, mut acl, mut descriptor) = (null_mut(), null_mut(), null_mut());
    // SAFETY: The file is live and all requested out pointers point to writable locals.
    if unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut acl,
            null_mut(),
            &mut descriptor,
        )
    } != 0
    {
        return Err(PrivacyUnavailable);
    }
    let _allocation = LocalAllocation(descriptor);
    if owner.is_null() {
        return Err(PrivacyUnavailable);
    }
    let owner = sid_text(owner)?;
    if owner != current_sid()? {
        return Err(ForeignOwner);
    }
    if acl.is_null() {
        return Err(NotPrivate);
    }
    // SAFETY: acl points to the system-provided ACL in the live descriptor.
    for index in 0..u32::from(unsafe { (*acl).AceCount }) {
        let mut raw = null_mut();
        // SAFETY: index is within the ACL's advertised count and raw is an out pointer.
        if unsafe { GetAce(acl, index, &mut raw) } == 0 {
            return Err(PrivacyUnavailable);
        }
        // SAFETY: GetAce returned a pointer to an ACE that begins with ACE_HEADER.
        let header = unsafe { &*raw.cast::<ACE_HEADER>() };
        match header.AceType {
            1 => continue, // ACCESS_DENIED_ACE_TYPE grants nothing.
            0 if usize::from(header.AceSize) >= size_of::<ACCESS_ALLOWED_ACE>() => (),
            _ => return Err(NotPrivate), // Do not interpret an unfamiliar grant format.
        }
        // SAFETY: The system-provided basic allow ACE stores its SID inline at SidStart.
        let sid = unsafe { &raw mut (*raw.cast::<ACCESS_ALLOWED_ACE>()).SidStart };
        let text = sid_text(sid.cast())?;
        if text != owner && !matches!(text.as_str(), "S-1-5-18" | "S-1-5-32-544") {
            return Err(NotPrivate);
        }
    }
    Ok(())
}

pub(crate) fn is_reparse(meta: &std::fs::Metadata) -> bool {
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

pub(crate) fn open_file(path: &Path, write: bool) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(write)
        .share_mode(ALL_SHARES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

pub(crate) fn discard(path: &Path) -> io::Result<()> {
    let file = OpenOptions::new()
        .access_mode(DELETE)
        .share_mode(ALL_SHARES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let disposition = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS,
    };
    // SAFETY: The handle and correctly sized disposition buffer are live. POSIX deletion
    // removes the name on close even if a concurrent metadata reader still has it open.
    if unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfoEx,
            (&raw const disposition).cast(),
            size_of_val(&disposition) as u32,
        )
    } == 0
    {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub(crate) fn publish(from: &Path, to: &Path) -> io::Result<()> {
    let (from, to) = (wide(from)?, wide(to)?);
    // SAFETY: Both paths are NUL-terminated. No replace or copy fallback is requested.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}
