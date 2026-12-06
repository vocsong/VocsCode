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
    // comm is parenthesized, can contain spaces and ')' and need not be UTF-8.
    stat.rsplit(|byte| *byte == b')')
        .next()
        .and_then(|fields| {
            fields
                .split(|byte| byte.is_ascii_whitespace())
                .filter(|f| !f.is_empty())
                .nth(19)
        })
        .and_then(|ticks| std::str::from_utf8(ticks).ok()?.parse().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing /proc stat starttime"))
}
