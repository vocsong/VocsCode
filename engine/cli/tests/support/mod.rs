use std::{
    env,
    fs::{self, File, OpenOptions, TryLockError},
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    sync::atomic::{AtomicU64, Ordering},
    thread,
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use vocs_engine_transport::PrivateDir;

const ENGINE: &str = env!("CARGO_BIN_EXE_vocs-engine");
const WORKER: &str = env!("CARGO_BIN_EXE_vocs-cli-fixture-worker");

/// The `vocs-engine` under test: the binary Cargo built for this suite, or the packaged binary named
/// by `VOCS_ENGINE_BIN` (set by `engine-check.mjs --package`). A named binary that is missing fails
/// every test instead of falling back to the Cargo build.
pub fn engine_binary() -> PathBuf {
    match env::var_os("VOCS_ENGINE_BIN") {
        Some(path) => {
            let path = PathBuf::from(path);
            assert!(
                path.is_absolute() && path.is_file(),
                "VOCS_ENGINE_BIN must name an existing absolute file: {}",
                path.display()
            );
            path
        }
        None => PathBuf::from(ENGINE),
    }
}
/// The upper limit for something that must happen. Reaching it is a failure, so it only has to be
/// longer than the slowest machine needs; it must also exceed `CLIENT_WAIT_MS`.
const WAIT: Duration = Duration::from_secs(120);
/// The longest wait the CLI accepts. Its 5 s default is for people; a loaded machine can need more
/// for one disk-synced exchange. Tests of the deadline itself pass their own `--timeout-ms`.
const CLIENT_WAIT_MS: &str = "60000";
static NEXT: AtomicU64 = AtomicU64::new(0);

pub fn until<T>(what: &str, mut poll: impl FnMut() -> Option<T>) -> T {
    let start = Instant::now();
    loop {
        if let Some(value) = poll() {
            return value;
        }
        assert!(start.elapsed() < WAIT, "timed out: {what}");
        thread::sleep(Duration::from_millis(10));
    }
}

pub fn profile_parent() -> PathBuf {
    #[cfg(windows)]
    {
        PathBuf::from(env::var_os("LOCALAPPDATA").expect("Windows profile directory"))
    }
    #[cfg(target_os = "linux")]
    {
        env::temp_dir()
    }
}

pub struct Temp(pub PathBuf);
impl Temp {
    pub fn new(parent: PathBuf) -> Self {
        let mut nonce = [0; 16];
        getrandom::fill(&mut nonce).unwrap();
        let dir = parent.join(format!(
            "vocs-engine-test-{:032x}",
            u128::from_ne_bytes(nonce)
        ));
        drop(
            PrivateDir::create(&dir)
                .expect("test profile must be on a supported private filesystem"),
        );
        Self(dir)
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            eprintln!("test profile cleanup failed: {error}");
            assert!(thread::panicking());
        }
    }
}

pub struct Process {
    child: Child,
    output: PathBuf,
    err: PathBuf,
}
impl Process {
    pub fn spawn(command: &mut Command, root: &Path) -> Self {
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        let output = root.join(format!("stdout-{id}"));
        let err = root.join(format!("stderr-{id}"));
        let child = command
            .stdin(Stdio::null())
            .stdout(File::create(&output).unwrap())
            .stderr(File::create(&err).unwrap())
            .spawn()
            .unwrap();
        Self { child, output, err }
    }

    pub fn wait(&mut self) -> ExitStatus {
        until("process exit", || self.child.try_wait().unwrap())
    }
    pub fn kill(&mut self) {
        if self.child.try_wait().unwrap().is_none() {
            self.child.kill().unwrap();
            assert!(!self.wait().success());
        }
    }
    pub fn stdout(&self) -> String {
        String::from_utf8(self.stdout_bytes()).unwrap()
    }
    pub fn stdout_bytes(&self) -> Vec<u8> {
        fs::read(&self.output).unwrap()
    }
    pub fn stderr(&self) -> String {
        fs::read_to_string(&self.err).unwrap()
    }
    pub fn assert_running(&mut self) {
        assert!(
            self.child.try_wait().unwrap().is_none(),
            "{}",
            self.stderr()
        );
    }
}
impl Drop for Process {
    fn drop(&mut self) {
        if self.child.try_wait().is_ok_and(|status| status.is_none()) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

pub struct Profile {
    pub temp: Temp,
}
impl Profile {
    pub fn init() -> Self {
        Self::under(profile_parent())
    }

    pub fn under(parent: PathBuf) -> Self {
        let p = Self {
            temp: Temp::new(parent),
        };
        for folder in ["workspace", "other-workspace"] {
            fs::create_dir(p.temp.0.join(folder)).unwrap();
        }
        let grant = p.invoke(
            None,
            &[
                "init",
                "--workspace",
                &p.workspace(),
                "--workspace",
                &p.other_workspace(),
            ],
            0,
        );
        p.write_grant("owner", &grant);
        p
    }

    pub fn state(&self) -> PathBuf {
        self.temp.0.join("state")
    }
    pub fn workspace(&self) -> String {
        self.temp.0.join("workspace").to_str().unwrap().into()
    }
    pub fn other_workspace(&self) -> String {
        self.temp.0.join("other-workspace").to_str().unwrap().into()
    }
    pub fn grant(&self, who: &str) -> PathBuf {
        self.temp.0.join(format!("grant-{who}.json"))
    }
    pub fn write_grant(&self, who: &str, grant: &Value) {
        fs::write(self.grant(who), serde_json::to_vec(grant).unwrap()).unwrap();
    }
    pub fn token(&self, who: &str) -> String {
        let data: Value = serde_json::from_slice(&fs::read(self.grant(who)).unwrap()).unwrap();
        data["token"].as_str().unwrap().into()
    }

    fn command(&self, who: Option<&str>, args: &[&str]) -> Command {
        let mut command = Command::new(engine_binary());
        command.args(args).arg("--state").arg(self.state());
        if let Some(who) = who {
            command.arg("--grant-file").arg(self.grant(who));
            // `chat` is the one command with a grant that takes no client deadline.
            if args[0] != "chat" && !args.contains(&"--timeout-ms") {
                command.args(["--timeout-ms", CLIENT_WAIT_MS]);
            }
        }
        command
    }

    pub fn spawn(&self, who: Option<&str>, args: &[&str]) -> Process {
        Process::spawn(&mut self.command(who, args), &self.temp.0)
    }

    pub fn invoke(&self, who: Option<&str>, args: &[&str], exit: i32) -> Value {
        let mut p = self.spawn(who, args);
        let status = p.wait();
        let stderr = p.stderr();
        self.assert_redacted(&stderr);
        assert_eq!(
            status.code(),
            Some(exit),
            "{:?}: {stderr}",
            &args[..args.len().min(2)]
        );
        serde_json::from_str(&p.stdout()).expect("one JSON reply")
    }

    pub fn rpc(&self, who: &str, args: &[&str]) -> Value {
        self.invoke(Some(who), args, 0)
    }
    pub fn rejects(&self, who: &str, args: &[&str], code: &str) {
        let reply = self.invoke(Some(who), args, 1);
        assert_eq!(reply["code"], code, "{reply}");
    }

    pub fn assert_redacted(&self, text: &str) {
        for file in fs::read_dir(&self.temp.0).unwrap() {
            let file = file.unwrap();
            let name = file.file_name();
            if let Some(who) = name
                .to_str()
                .and_then(|s| s.strip_prefix("grant-")?.strip_suffix(".json"))
            {
                assert!(
                    !text.contains(&self.token(who)),
                    "diagnostic contained a grant credential"
                );
            }
        }
    }

    pub fn config(&self, script: &str) -> PathBuf {
        let file = self.temp.0.join("config.json");
        let program = if script == "missing" {
            self.temp.0.join("missing.exe")
        } else {
            WORKER.into()
        };
        let value = json!({
            "worker": {"program": program, "args": [script, self.temp.0.join("worker-starts")], "env": {}},
            "harness": {"id":"pi", "runtime":"sdk", "model":{"provider":"offline","model":"fixture"},
                "sdk":self.temp.0, "profile":self.temp.0},
            "resources":self.temp.0,
            // `no-ready` is meant to reach its start timeout, but only after it has recorded its
            // start. Every other script cooperates, so its waits end at the event, not the limit.
            "limits": {"start_timeout_ms": if script == "no-ready" { 15_000 } else { 60_000 },
                "stop_grace_ms":60_000, "exit_grace_ms":60_000, "termination_grace_ms":20_000}
        });
        fs::write(&file, serde_json::to_vec(&value).unwrap()).unwrap();
        file
    }

    pub fn serve<'a>(&'a self, config: &Path) -> Server<'a> {
        let process = self.spawn(None, &["serve", "--config", config.to_str().unwrap()]);
        let mut server = Server {
            profile: self,
            process,
        };
        until("engine readiness", || {
            let stdout = server.process.stdout();
            if let Ok(ready) = serde_json::from_str::<Value>(&stdout) {
                assert_eq!(ready["outcome"], "serving", "{}", server.process.stderr());
                return Some(());
            }
            server.process.assert_running();
            None
        });
        server
    }

    pub fn starts(&self) -> Vec<u32> {
        fs::read_to_string(self.temp.0.join("worker-starts"))
            .unwrap_or_default()
            .lines()
            .filter_map(|line| line.parse().ok())
            .collect()
    }

    pub fn worker_gone(&self, pid: u32) -> bool {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open(self.temp.0.join(format!("worker-{pid}.lock")))
            .unwrap();
        match file.try_lock() {
            Ok(()) => true,
            Err(TryLockError::WouldBlock) => false,
            Err(TryLockError::Error(error)) => {
                panic!("could not check fixture process lock: {error}")
            }
        }
    }

    pub fn issue(&self, who: &str, session: &str, access: &[&str]) {
        let mut args = vec![
            "grant",
            "create",
            "--client-id",
            who,
            "--session-id",
            session,
        ];
        args.extend_from_slice(access);
        self.write_grant(who, &self.invoke(None, &args, 0));
    }

    pub fn create(&self, intent: &str, workspace: Option<&str>) -> String {
        let mut args = vec![
            "session",
            "create",
            "--intent-id",
            intent,
            "--kind",
            if workspace.is_some() { "job" } else { "bot" },
        ];
        if let Some(path) = workspace {
            args.extend(["--workspace", path]);
        }
        str_field(&self.rpc("owner", &args), "session_id").into()
    }

    pub fn snapshot(&self, who: &str, id: &str) -> Value {
        self.rpc(who, &["session", "get", "--session-id", id])["snapshot"].take()
    }

    pub fn wait_for(&self, id: &str, label: &str, check: impl Fn(&Value) -> bool) -> Value {
        until(label, || {
            let state = self.snapshot("owner", id);
            check(&state).then_some(state)
        })
    }

    pub fn acquire(&self, who: &str, id: &str, intent: &str) -> Value {
        let s = self.snapshot(who, id);
        self.rpc(
            who,
            &[
                "control",
                "acquire",
                "--session-id",
                id,
                "--intent-id",
                intent,
                "--generation",
                &s["controller_generation"].to_string(),
                "--revision",
                &s["revision"].to_string(),
            ],
        )
    }

    pub fn submit(&self, id: &str, intent: &str) -> Value {
        let s = self.snapshot("owner", id);
        self.rpc(
            "owner",
            &submit_args(
                id,
                intent,
                &s["controller_generation"].to_string(),
                &s["revision"].to_string(),
            ),
        )
    }

    pub fn events(&self, id: &str, after: u64) -> Vec<Value> {
        let reply = self.rpc(
            "owner",
            &[
                "session",
                "events",
                "--session-id",
                id,
                "--after-seq",
                &after.to_string(),
            ],
        );
        reply["events"].as_array().unwrap().clone()
    }

    pub fn inject(&self, frame: &Value) -> PathBuf {
        // Fault-injection seam: emulate an atomically published request whose client never collects.
        let name = format!("{:032x}", NEXT.fetch_add(1, Ordering::Relaxed));
        let requests = self.state().join("requests");
        let stage = requests.join(format!("{name}.tmp"));
        fs::write(&stage, serde_json::to_vec(frame).unwrap()).unwrap();
        fs::rename(&stage, requests.join(&name)).unwrap();
        self.state().join("replies").join(name)
    }
}

#[cfg(windows)]
pub fn deny_file_creation(path: &Path, deny: bool, captures: &Path) -> std::io::Result<()> {
    let mut cmd = Command::new("icacls.exe");
    cmd.arg(path);
    if deny {
        cmd.args(["/deny", "*S-1-1-0:(WD)"]);
    } else {
        cmd.args(["/remove:d", "*S-1-1-0"]);
    }
    let mut process = Process::spawn(&mut cmd, captures);
    if process.wait().success() {
        Ok(())
    } else {
        Err(std::io::Error::other("fixture ACL operation failed"))
    }
}

pub fn str_field<'a>(value: &'a Value, name: &str) -> &'a str {
    value[name].as_str().unwrap()
}

pub fn submit_args<'a>(
    id: &'a str,
    intent: &'a str,
    generation: &'a str,
    revision: &'a str,
) -> [&'a str; 12] {
    [
        "turn",
        "submit",
        "--session-id",
        id,
        "--intent-id",
        intent,
        "--generation",
        generation,
        "--revision",
        revision,
        "--text",
        "offline fixture",
    ]
}

pub struct Server<'a> {
    profile: &'a Profile,
    pub process: Process,
}
impl Server<'_> {
    pub fn stop(mut self) {
        self.profile.invoke(None, &["stop"], 0);
        assert!(self.process.wait().success(), "{}", self.process.stderr());
        self.profile.assert_redacted(&self.process.stderr());
        assert!(
            self.profile
                .starts()
                .iter()
                .all(|pid| self.profile.worker_gone(*pid))
        );
    }

    pub fn crash(mut self) {
        self.process.kill();
        until("worker exits after parent death", || {
            self.profile
                .starts()
                .iter()
                .all(|pid| self.profile.worker_gone(*pid))
                .then_some(())
        });
    }
}
impl Drop for Server<'_> {
    fn drop(&mut self) {
        if self
            .process
            .child
            .try_wait()
            .is_ok_and(|status| status.is_none())
        {
            // Request shutdown before falling back to killing the test-owned engine.
            let mut stop = self.profile.spawn(None, &["stop"]);
            let start = Instant::now();
            while start.elapsed() < WAIT {
                if !self
                    .process
                    .child
                    .try_wait()
                    .is_ok_and(|status| status.is_none())
                {
                    return;
                }
                if stop
                    .child
                    .try_wait()
                    .is_ok_and(|status| status.is_some_and(|status| !status.success()))
                {
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            self.process.kill();
        }
    }
}
