use std::path::Path;
use std::time::Duration;

use vocs_engine_protocol::worker::{RouteAuth, RouteName, RouteReadiness};
use vocs_engine_protocol::{CheckName, DoctorCheck, Readiness};
use vocs_engine_runner::{ProbeFailure, StartError, Termination, probe};
use vocs_engine_transport::PrivateDir;

use crate::{config::Config, local};

// Includes worker startup, parallel CLI probes (including their shutdown), reply and worker exit.
const TIMEOUT: Duration = Duration::from_secs(22);

pub fn checks(root: &Path, config: &Config) -> Vec<DoctorCheck> {
    if config.readiness.is_empty() {
        return Vec::new();
    }
    match observe(root, config) {
        Ok(routes) => routes
            .into_iter()
            .map(|entry| {
                // The worker's free text (including version output) is not part of the public reply.
                // No pattern matching could reliably distinguish an arbitrary account ID or secret
                // from advice. Generate advice from the validated types instead.
                let detail = match entry.status {
                    Readiness::Ready => "The CLI reports ready.",
                    Readiness::Missing => "Configure an executable for this route.",
                    Readiness::Incompatible => "The CLI is incompatible. Check its installation.",
                    Readiness::SignInNeeded => "Sign in with the official CLI, then check again.",
                    Readiness::RouteVerified if entry.route == RouteName::Antigravity => {
                        "The Antigravity CLI used its saved sign-in with API-key overrides removed."
                    }
                    Readiness::RouteVerified => "The CLI reported the expected sign-in route.",
                    Readiness::RouteMismatch if entry.auth == Some(RouteAuth::Subscription) => {
                        "The launch environment overrides the reported subscription route."
                    }
                    Readiness::RouteMismatch => {
                        "The CLI did not report the expected sign-in route."
                    }
                    Readiness::TargetUnavailable => "The target is unavailable.",
                    Readiness::Unknown => "The CLI check could not establish the sign-in route.",
                };
                check(entry.route, entry.status, entry.auth, detail)
            })
            .collect(),
        Err(detail) => config
            .readiness
            .iter()
            .map(|entry| check(entry.route, Readiness::Unknown, None, detail))
            .collect(),
    }
}

fn check(
    route: RouteName,
    status: Readiness,
    auth: Option<RouteAuth>,
    detail: &str,
) -> DoctorCheck {
    let name = match route {
        RouteName::ClaudeCode => CheckName::ClaudeCode,
        RouteName::Antigravity => CheckName::Antigravity,
    };
    DoctorCheck {
        name,
        status,
        detail: Some(detail.into()),
        auth,
    }
}

fn observe(root: &Path, config: &Config) -> Result<Vec<RouteReadiness>, &'static str> {
    if !config.program_present() {
        return Err("Readiness worker program is missing.");
    }
    let nonce = local::random().map_err(|_| "Could not prepare a private probe directory.")?;
    let state = PrivateDir::create(&root.join(format!("probe-{nonce}")))
        .map_err(|_| "Could not prepare a private probe directory.")?;
    let path = state.path().to_owned();
    let spec = config.spec(path.clone(), &path);
    let report = probe(
        spec,
        config.readiness.clone(),
        TIMEOUT,
        config.limits.clone(),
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
        ProbeFailure::Timeout => "Readiness worker timed out.",
        ProbeFailure::WrongReply => "Readiness worker protocol violation.",
        ProbeFailure::Io => "Readiness worker communication failed.",
        ProbeFailure::UncleanExit => "Readiness worker did not exit cleanly.",
    })
}
