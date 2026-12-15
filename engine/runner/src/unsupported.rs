use std::io::{self, Read};
use std::process::{Child, Command};

use crate::{ProcessStart, StartError};

pub(crate) struct Tree {
    _private: (),
}

fn unavailable<T>() -> io::Result<T> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "process containment unavailable",
    ))
}

impl Tree {
    pub(crate) fn leader_exited(&self, _: &mut Child) -> io::Result<bool> {
        unavailable()
    }
    pub(crate) fn needs_force(&self, _: &mut Child) -> io::Result<bool> {
        unavailable()
    }
    pub(crate) fn terminate(&self) -> io::Result<()> {
        unavailable()
    }
    pub(crate) fn empty(&self) -> io::Result<bool> {
        unavailable()
    }
}

pub(crate) fn spawn(_: &mut Command) -> Result<(Child, Tree, ProcessStart), StartError> {
    Err(StartError::unavailable(
        "process containment is supported on Windows and Linux",
    ))
}

pub(crate) fn prepare_pipes(_: &Child) -> io::Result<()> {
    unavailable()
}
pub(crate) trait PipeRead: Read {}
impl<T: Read> PipeRead for T {}
pub(crate) fn pipe_read<T: Read>(_: &mut T, _: &mut [u8]) -> io::Result<usize> {
    unavailable()
}
