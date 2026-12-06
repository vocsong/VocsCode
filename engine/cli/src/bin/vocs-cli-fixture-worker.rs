//! Offline process fixture for the CLI integration tests.
#[path = "vocs-cli-fixture-worker/scenarios.rs"]
mod scenarios;

use std::{
    env,
    fs::{File, OpenOptions},
    io::{self, Write},
    process,
};

fn main() -> io::Result<()> {
    let mut args = env::args_os().skip(1);
    let script = args.next().ok_or(io::ErrorKind::InvalidInput)?;
    let _live = if let Some(start_log) = args.next() {
        // Observe process exit in tests without taking action on a saved PID.
        let log = std::path::PathBuf::from(start_log);
        let live = File::create_new(log.with_file_name(format!("worker-{}.lock", process::id())))?;
        live.lock()?;
        writeln!(
            OpenOptions::new().create(true).append(true).open(log)?,
            "{}",
            process::id()
        )?;
        Some(live)
    } else {
        None
    };
    let script = script.to_str().ok_or(io::ErrorKind::InvalidInput)?;
    if scenarios::selected(script) {
        scenarios::run(script)
    } else {
        vocs_engine_runner::fixture::run(&env::current_exe()?, script)
    }
}
