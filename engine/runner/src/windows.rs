#![allow(unsafe_code)]

use std::io::{self, Read};
use std::mem::{size_of, size_of_val};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::process::{Child, Command};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{FILETIME, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
    QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
};
use windows_sys::Win32::System::Pipes::{PIPE_NOWAIT, PeekNamedPipe, SetNamedPipeHandleState};
use windows_sys::Win32::System::Threading::{
    CREATE_SUSPENDED, GetProcessIdOfThread, GetProcessTimes, OpenThread, ResumeThread,
    THREAD_QUERY_LIMITED_INFORMATION, THREAD_SUSPEND_RESUME,
};

use crate::{ProcessStart, StartError};

struct Handle(OwnedHandle);

impl Handle {
    /// The caller must transfer an owned handle, or a Win32 failure sentinel.
    unsafe fn own(handle: HANDLE) -> io::Result<Self> {
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            Err(io::Error::last_os_error())
        } else {
            // SAFETY: the caller transfers ownership of a valid Win32 handle.
            Ok(Self(unsafe { OwnedHandle::from_raw_handle(handle.cast()) }))
        }
    }

    fn raw(&self) -> HANDLE {
        self.0.as_raw_handle().cast()
    }
}

pub(crate) struct Tree(Handle);

impl Tree {
    fn new() -> io::Result<Self> {
        // SAFETY: null inputs request a new unnamed, non-inheritable job.
        let job = unsafe { Handle::own(CreateJobObjectW(null(), null())) }?;
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the job is live, and the input buffer has the size/layout of the selected class.
        ok(unsafe {
            SetInformationJobObject(
                job.raw(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of_val(&limits) as u32,
            )
        })?;
        Ok(Self(job))
    }

    pub(crate) fn leader_exited(&self, child: &mut Child) -> io::Result<bool> {
        Ok(child.try_wait()?.is_some())
    }

    pub(crate) fn needs_force(&self, _: &mut Child) -> io::Result<bool> {
        Ok(!self.empty()?)
    }

    pub(crate) fn terminate(&self) -> io::Result<()> {
        // SAFETY: the job handle remains owned for the duration of this call.
        ok(unsafe { TerminateJobObject(self.0.raw(), 1) })
    }

    pub(crate) fn empty(&self) -> io::Result<bool> {
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: the output buffer is writable and sized for the selected information class.
        ok(unsafe {
            QueryInformationJobObject(
                self.0.raw(),
                JobObjectBasicAccountingInformation,
                (&raw mut accounting).cast(),
                size_of_val(&accounting) as u32,
                null_mut(),
            )
        })?;
        Ok(accounting.ActiveProcesses == 0)
    }
}

pub(crate) fn spawn(command: &mut Command) -> Result<(Child, Tree, ProcessStart), StartError> {
    let unavailable = |error: io::Error| StartError::unavailable(format!("Windows job: {error}"));
    let job = Tree::new().map_err(unavailable)?;
    let mut child = command
        .creation_flags(CREATE_SUSPENDED)
        .spawn()
        .map_err(StartError::Launch)?;
    match attach_and_resume(&child, &job) {
        Ok(start) => Ok((child, job, start)),
        Err(error) => {
            // No worker code ran if assigning the job or resuming its primary thread failed.
            if child.kill().is_ok() {
                let _ = child.wait();
            }
            Err(unavailable(error))
        }
    }
}

fn attach_and_resume(child: &Child, job: &Tree) -> io::Result<ProcessStart> {
    let process = child.as_raw_handle().cast();
    // SAFETY: both handles are live and the process has not executed user code yet.
    ok(unsafe { AssignProcessToJobObject(job.0.raw(), process) })?;
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // SAFETY: the child owns the process handle, and all four outputs are writable FILETIMEs.
    ok(unsafe { GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) })?;
    let primary = suspended_thread(child.id())?;
    // SAFETY: this is the live initial thread of the job-assigned child and we own its handle.
    if unsafe { ResumeThread(primary.raw()) } == u32::MAX {
        return Err(io::Error::last_os_error());
    }
    Ok(ProcessStart::WindowsFileTime(
        (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime),
    ))
}

fn suspended_thread(pid: u32) -> io::Result<Handle> {
    // std closes the original thread handle; a CREATE_SUSPENDED child has just its initial thread.
    // SAFETY: these arguments request a system-wide thread snapshot with no borrowed pointers.
    let snapshot = unsafe { Handle::own(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0)) }?;
    let mut entry = THREADENTRY32 {
        dwSize: size_of::<THREADENTRY32>() as u32,
        ..THREADENTRY32::default()
    };
    // SAFETY: snapshot is live and entry is writable with the required size field initialized.
    let mut found = unsafe { Thread32First(snapshot.raw(), &mut entry) };
    while found != 0 {
        if entry.dwSize as usize >= size_of::<THREADENTRY32>() && entry.th32OwnerProcessID == pid {
            // SAFETY: OpenThread takes scalar arguments, and a successful handle is owned here.
            let thread = unsafe {
                Handle::own(OpenThread(
                    THREAD_SUSPEND_RESUME | THREAD_QUERY_LIMITED_INFORMATION,
                    0,
                    entry.th32ThreadID,
                ))
            }?;
            // SAFETY: the opened thread handle is live; check ownership before resuming.
            if unsafe { GetProcessIdOfThread(thread.raw()) } == pid {
                return Ok(thread);
            }
        }
        entry.dwSize = size_of::<THREADENTRY32>() as u32;
        // SAFETY: same live snapshot and initialized writable entry as for Thread32First.
        found = unsafe { Thread32Next(snapshot.raw(), &mut entry) };
    }
    Err(io::Error::other("suspended worker thread not found"))
}

fn ok(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub(crate) fn prepare_pipes(child: &Child) -> io::Result<()> {
    let input = child.stdin.as_ref().expect("piped stdin").as_raw_handle();
    let mode = PIPE_NOWAIT;
    // SAFETY: stdin is an owned pipe handle; mode points to a DWORD; other options are unchanged.
    ok(unsafe { SetNamedPipeHandleState(input.cast(), &mode, null(), null()) })
}

pub(crate) trait PipeRead: Read + AsRawHandle {}
impl<T: Read + AsRawHandle> PipeRead for T {}

pub(crate) fn pipe_read<T: Read + AsRawHandle>(
    pipe: &mut T,
    bytes: &mut [u8],
) -> io::Result<usize> {
    use windows_sys::Win32::Foundation::{ERROR_BROKEN_PIPE, ERROR_PIPE_NOT_CONNECTED};
    let mut available = 0;
    // SAFETY: pipe is live, and available is the only supplied writable output.
    let result = unsafe {
        PeekNamedPipe(
            pipe.as_raw_handle().cast(),
            null_mut(),
            0,
            null_mut(),
            &mut available,
            null_mut(),
        )
    };
    if let Err(error) = ok(result) {
        return match error.raw_os_error().map(|code| code as u32) {
            Some(ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED) => Ok(0),
            _ => Err(error),
        };
    }
    if available == 0 {
        return Err(io::ErrorKind::WouldBlock.into());
    }
    // This thread is the pipe's only reader, so the observed bytes cannot be consumed elsewhere.
    let count = bytes.len().min(available as usize);
    pipe.read(&mut bytes[..count])
}
