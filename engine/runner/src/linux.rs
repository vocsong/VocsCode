use rustix::io::Errno;
use rustix::process::{
    Pid, Signal, WaitId, WaitIdOptions, kill_process_group, test_kill_process_group, waitid,
};
use std::io;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command};

use crate::{ProcessStart, StartError};

pub(crate) struct Tree(Pid);

impl Tree {
    pub(crate) fn leader_exited(&self, _child: &mut Child) -> io::Result<bool> {
        // Keep the leader waitable to pin the PGID until we have signaled the group.
        let flags = WaitIdOptions::EXITED | WaitIdOptions::NOHANG | WaitIdOptions::NOWAIT;
        loop {
            match waitid(WaitId::Pid(self.0), flags) {
                Err(Errno::INTR) => continue,
                result => return Ok(result?.is_some()),
            }
        }
    }

    pub(crate) fn needs_force(&self, child: &mut Child) -> io::Result<bool> {
        if !self.leader_exited(child)? {
            return Ok(true);
        }
        // The waitable leader is itself a zombie. Look for other group members before
        // signaling, then require the kernel's empty-group check after reaping. The scan
        // only avoids needless escalation; it is never the proof of an empty group.
        let scan = || -> io::Result<bool> {
            for entry in std::fs::read_dir("/proc")? {
                let entry = entry?;
                let Some(pid) = entry
                    .file_name()
                    .to_str()
                    .and_then(|name| name.parse::<i32>().ok())
                else {
                    continue;
                };
                if pid == self.0.as_raw_pid() {
                    continue;
                }
                let stat = match std::fs::read(entry.path().join("stat")) {
                    Ok(stat) => stat,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                    Err(error) => return Err(error),
                };
                if stat_number::<i32>(&stat, 2)? == self.0.as_raw_pid() {
                    return Ok(true);
                }
            }
            Ok(false)
        };
        Ok(scan().unwrap_or(true))
    }

    pub(crate) fn terminate(&self) -> io::Result<()> {
        match kill_process_group(self.0, Signal::KILL) {
            Ok(()) | Err(Errno::SRCH) => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    pub(crate) fn empty(&self) -> io::Result<bool> {
        match test_kill_process_group(self.0) {
            Ok(()) | Err(Errno::PERM) => Ok(false),
            Err(Errno::SRCH) => Ok(true),
            Err(error) => Err(error.into()),
        }
    }
}

pub(crate) fn spawn(command: &mut Command) -> Result<(Child, Tree, ProcessStart), StartError> {
    let unavailable =
        |error: io::Error| StartError::unavailable(format!("Linux process identity: {error}"));
    let boot_id =
        std::fs::read_to_string("/proc/sys/kernel/random/boot_id").map_err(unavailable)?;
    let mut child = command
        .process_group(0)
        .spawn()
        .map_err(StartError::Launch)?;
    let tree = Tree(Pid::from_raw(child.id() as i32).expect("Linux child PID is positive"));
    match start_ticks(child.id()) {
        Ok(ticks) => Ok((
            child,
            tree,
            ProcessStart::LinuxBootTicks {
                boot_id: boot_id.trim().into(),
                ticks,
            },
        )),
        Err(error) => {
            let _ = tree.terminate();
            let _ = child.kill();
            let _ = child.wait();
            Err(unavailable(error))
        }
    }
}

fn start_ticks(pid: u32) -> io::Result<u64> {
    let stat = std::fs::read(format!("/proc/{pid}/stat"))?;
    stat_number(&stat, 19)
}

fn stat_number<T: std::str::FromStr>(stat: &[u8], field: usize) -> io::Result<T> {
    // comm is parenthesized, can contain spaces and ')' and need not be UTF-8.
    stat.rsplit(|byte| *byte == b')')
        .next()
        .and_then(|fields| {
            fields
                .split(|byte| byte.is_ascii_whitespace())
                .filter(|f| !f.is_empty())
                .nth(field)
        })
        .and_then(|ticks| std::str::from_utf8(ticks).ok()?.parse().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing /proc stat field"))
}

pub(crate) fn prepare_pipes(child: &Child) -> io::Result<()> {
    use rustix::fd::AsFd;
    use rustix::fs::{OFlags, fcntl_getfl, fcntl_setfl};
    for pipe in [
        child.stdin.as_ref().unwrap().as_fd(),
        child.stdout.as_ref().unwrap().as_fd(),
        child.stderr.as_ref().unwrap().as_fd(),
    ] {
        fcntl_setfl(pipe, fcntl_getfl(pipe)? | OFlags::NONBLOCK)?;
    }
    Ok(())
}

pub(crate) trait PipeRead: io::Read {}
impl<T: io::Read> PipeRead for T {}

pub(crate) fn pipe_read<T: io::Read>(pipe: &mut T, bytes: &mut [u8]) -> io::Result<usize> {
    pipe.read(bytes)
}
