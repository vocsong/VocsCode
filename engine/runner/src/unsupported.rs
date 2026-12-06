use std::io;
use std::process::{Child, Command};

use crate::{ProcessStart, StartError};

pub(crate) enum Tree {}

impl Tree {
    pub(crate) fn leader_exited(&self, _: &mut Child) -> io::Result<bool> {
        match *self {}
    }

    pub(crate) fn terminate(&self) -> io::Result<()> {
        match *self {}
    }

    pub(crate) fn empty(&self) -> io::Result<bool> {
        match *self {}
    }
}

pub(crate) fn spawn(_: &mut Command) -> Result<(Child, Tree, ProcessStart), StartError> {
    Err(StartError::unavailable(
        "process containment is supported on Windows and Linux",
    ))
}
