use std::path::Path;
use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, Ordering},
};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use vocs_engine_protocol::worker::{RouteAuth, RouteName, RouteReadiness};
use vocs_engine_protocol::{CheckName, DoctorCheck, DoctorReadiness, Readiness, ReadinessState};
use vocs_engine_runner::{Limits, ProbeFailure, StartError, Termination, probe_cancellable};
use vocs_engine_transport::PrivateDir;

use crate::{config::Config, local};

// The checked-in worker budget also covers the existing shared ACP/capture helpers.
const WORKER_BUDGET: &str = include_str!("../../../src/engine-worker/probe-budget.json");
pub const CLIENT_WAIT_MS: u64 = 60_000;
const CLEANUP_CAP: Duration = Duration::from_secs(2);
const MAX_TEXT_BYTES: usize = 256;

fn probe_timeout() -> Duration {
    static TIMEOUT: OnceLock<Duration> = OnceLock::new();
    *TIMEOUT.get_or_init(|| {
        let budget: serde_json::Value =
            serde_json::from_str(WORKER_BUDGET).expect("worker probe budget");
        let ms = |key| budget[key].as_u64().expect("worker budget field");
        let claude = 2 * ms("claude_command_ms");
        let antigravity = ms("antigravity_check_ms") + ms("child_exit_grace_ms");
        Duration::from_millis(claude.max(antigravity) + ms("kill_tree_ms") + ms("worker_margin_ms"))
    })
}

const MAX_AGE: Duration = Duration::from_secs(30);
const PENDING: &str = "Readiness check started; run doctor again in a few seconds.";

#[derive(Default)]
pub struct Cache {
    running: Option<Running>,
    latest: Option<Completed>,
}

struct Running {
    cancelled: Arc<AtomicBool>,
    thread: JoinHandle<Completed>,
}

struct Completed {
    at: Instant,
    checked_ms: u64,
    checks: Vec<DoctorCheck>,
}

impl Completed {
    fn new(checks: Vec<DoctorCheck>) -> Self {
        Self {
            at: Instant::now(),
            checked_ms: local::now_ms(),
            checks,
        }
    }

    fn expired(&self, now: Instant) -> bool {
        now.duration_since(self.at) >= MAX_AGE
    }
}

impl Cache {
    pub fn request(&mut self, root: &Path, config: &Config) -> (Vec<DoctorCheck>, DoctorReadiness) {
        use ReadinessState::*;
        if config.readiness.is_empty() {
            return (
                Vec::new(),
                DoctorReadiness {
                    state: Never,
                    checked_ms: None,
                },
            );
        }
        if self
            .running
            .as_ref()
            .is_some_and(|job| job.thread.is_finished())
        {
            let job = self.running.take().expect("finished probe");
            self.latest = Some(job.thread.join().unwrap_or_else(|_| {
                Completed::new(unknown(config, "Readiness probe did not complete."))
            }));
        }
        let state = match (&self.running, &self.latest) {
            (Some(_), _) => Running,
            (None, Some(last)) if !last.expired(Instant::now()) => Fresh,
            (None, last) => {
                let first = last.is_none();
                // The expired snapshot is still usable while we start a refresh.
                if self.launch(root, config).is_err() {
                    self.latest = Some(Completed::new(unknown(
                        config,
                        "Could not start the readiness probe.",
                    )));
                    Fresh
                } else if first {
                    Running
                } else {
                    Stale
                }
            }
        };
        let (checks, checked_ms) = self.latest.as_ref().map_or_else(
            || (unknown(config, PENDING), None),
            |last| (last.checks.clone(), Some(last.checked_ms)),
        );
        (checks, DoctorReadiness { state, checked_ms })
    }

    fn launch(&mut self, root: &Path, config: &Config) -> std::io::Result<()> {
        let root = root.to_owned();
        let config = config.clone();
        let cancelled = Arc::new(AtomicBool::new(false));
        let token = Arc::clone(&cancelled);
        let thread = thread::Builder::new()
            .name("readiness-probe".into())
            .spawn(move || Completed::new(checks(&root, &config, &token)))?;
        self.running = Some(Running { cancelled, thread });
        Ok(())
    }

    pub fn cancel(&self) {
        if let Some(job) = &self.running {
            job.cancelled.store(true, Ordering::Release);
        }
    }

    pub fn shutdown(&mut self) {
        self.cancel();
        if let Some(job) = self.running.take() {
            // A cancelled probe is not cached or published.
            let _ = job.thread.join();
        }
    }
}

impl Drop for Cache {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn unknown(config: &Config, detail: &str) -> Vec<DoctorCheck> {
    config
        .readiness
        .iter()
        .map(|entry| {
            check(
                entry.route,
                Readiness::Unknown,
                None,
                Some(detail.into()),
                None,
            )
        })
        .collect()
}

fn checks(root: &Path, config: &Config, cancelled: &AtomicBool) -> Vec<DoctorCheck> {
    match observe(root, config, cancelled) {
        Ok(routes) => routes
            .into_iter()
            .map(|entry| {
                check(
                    entry.route,
                    entry.status,
                    entry.auth,
                    public_text(entry.detail.as_deref(), config),
                    public_text(entry.version.as_deref(), config),
                )
            })
            .collect(),
        Err(detail) => unknown(config, detail),
    }
}

fn check(
    route: RouteName,
    status: Readiness,
    auth: Option<RouteAuth>,
    detail: Option<String>,
    version: Option<String>,
) -> DoctorCheck {
    let name = match route {
        RouteName::ClaudeCode => CheckName::ClaudeCode,
        RouteName::Antigravity => CheckName::Antigravity,
    };
    DoctorCheck {
        name,
        status,
        detail,
        auth,
        version,
    }
}

// Reject a whole unsafe field before truncating it. A truncated secret is still private.
fn public_text(raw: Option<&str>, config: &Config) -> Option<String> {
    let text = raw?.trim();
    if text.is_empty()
        || text.contains(['/', '\\', '@'])
        || text.chars().any(char::is_control)
        || config.carries_env_value(text)
    {
        return None;
    }
    let lower = text.to_ascii_lowercase();
    if [
        "accountid",
        "account_id",
        "account-id",
        "account id",
        "private-account",
        "token:",
        "token=",
        "key:",
        "key=",
        "secret:",
        "secret=",
        "password:",
        "password=",
        "credential:",
        "credential=",
        "sk-",
        "ghp_",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
    {
        return None;
    }
    Some(
        text[..text.floor_char_boundary(MAX_TEXT_BYTES)]
            .trim_end()
            .into(),
    )
}

/// A probe never waits longer than `CLEANUP_CAP` for its tree to end, whatever a Session allows.
fn probe_limits(limits: &Limits) -> Limits {
    let mut limits = limits.clone();
    limits.termination_grace = limits.termination_grace.min(CLEANUP_CAP);
    limits
}

fn observe(
    root: &Path,
    config: &Config,
    cancelled: &AtomicBool,
) -> Result<Vec<RouteReadiness>, &'static str> {
    if !config.program_present() {
        return Err("Readiness worker program is missing.");
    }
    let nonce = local::random().map_err(|_| "Could not prepare a private probe directory.")?;
    let state = PrivateDir::create(&root.join(format!("probe-{nonce}")))
        .map_err(|_| "Could not prepare a private probe directory.")?;
    let path = state.path().to_owned();
    let spec = config.spec(path.clone(), &path);
    let report = probe_cancellable(
        spec,
        config.readiness.clone(),
        probe_timeout(),
        probe_limits(&config.limits),
        cancelled,
    );
    drop(state);
    // If a writer could still hold this directory, don't clean it up under that process.
    if !report
        .as_ref()
        .is_ok_and(|report| report.exit.tree != Termination::Proven)
    {
        let _ = std::fs::remove_dir_all(&path);
    }
    let report = report.map_err(|error| match error {
        StartError::Containment(_) => "Readiness worker containment is unavailable.",
        _ => "Could not launch the readiness worker.",
    })?;
    report.result.map_err(|error| match error {
        ProbeFailure::Cancelled => "Readiness probe stopped.",
        ProbeFailure::Timeout => "Readiness worker timed out.",
        ProbeFailure::WrongReply => "Readiness worker protocol violation.",
        ProbeFailure::Io => "Readiness worker communication failed.",
        ProbeFailure::UncleanExit => "Readiness worker did not exit cleanly.",
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_and_client_deadlines_cover_the_worker_and_shutdown() {
        let budget: serde_json::Value = serde_json::from_str(WORKER_BUDGET).unwrap();
        let ms = |key| budget[key].as_u64().unwrap();
        // These timeouts still belong to shared desktop helpers. Pin their actual values so a
        // later desktop change cannot silently invalidate the worker budget.
        let compact = |source: &str| source.replace(|c: char| c.is_whitespace() || c == '_', "");
        let acp = compact(include_str!("../../../src/main/harness/antigravity.ts"));
        let spawn = compact(include_str!("../../../src/main/harness/spawn.ts"));
        let acp_ms = ms("antigravity_check_ms");
        let exit_ms = ms("child_exit_grace_ms");
        let kill_ms = ms("kill_tree_ms");
        assert!(acp.contains(&format!("withTimeout(check(),{acp_ms},")));
        assert!(spawn.contains(&format!(
            "shutdownChild(child:ChildProcess,graceMs={exit_ms})"
        )));
        assert!(spawn.contains(&format!("setTimeout(finish,{kill_ms})")));
        let worst_ms = (acp_ms + exit_ms + kill_ms).max(2 * ms("claude_command_ms") + kill_ms);
        assert!(probe_timeout() > Duration::from_millis(worst_ms));
        assert!(Duration::from_millis(CLIENT_WAIT_MS) > MAX_AGE + probe_timeout() + CLEANUP_CAP);
    }

    #[test]
    fn a_probe_caps_its_cleanup_wait_but_keeps_a_shorter_one() {
        let long = Limits {
            termination_grace: Duration::from_secs(60),
            ..Limits::default()
        };
        assert_eq!(
            probe_limits(&long).termination_grace,
            Duration::from_secs(2)
        );
        let short = Limits {
            termination_grace: Duration::from_millis(500),
            ..Limits::default()
        };
        assert_eq!(
            probe_limits(&short).termination_grace,
            Duration::from_millis(500)
        );
        assert_eq!(probe_limits(&long).start_timeout, long.start_timeout);
    }

    #[test]
    fn a_completion_is_reusable_for_thirty_seconds() {
        let observation = Completed::new(Vec::new());
        assert!(!observation.expired(observation.at + Duration::from_millis(29_999)));
        assert!(observation.expired(observation.at + Duration::from_secs(30)));
    }
}
