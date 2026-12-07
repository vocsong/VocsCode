use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;
use vocs_engine_protocol::worker::{Harness, MAX_DOCTOR_ROUTES, RouteProbe};
use vocs_engine_protocol::{MAX_LINE_BYTES, Object};
use vocs_engine_runner::{Limits, WorkerSpec};

use crate::{Failure, Result, local::read_json};

pub const TARGET: &str = "local";
pub const HARNESS: &str = "pi";
pub const AUTH_ROUTE: &str = "offline";

#[derive(Clone)]
pub struct Config {
    program: PathBuf,
    args: Vec<OsString>,
    env: Vec<(OsString, OsString)>,
    pub resources: String,
    pub harness: Harness,
    pub max_workers: usize,
    pub limits: Limits,
    pub readiness: Vec<RouteProbe>,
}

impl Config {
    pub fn read(path: &Path) -> Result<Self> {
        let read = read_json(path, MAX_LINE_BYTES as u64).map_err(|_| invalid())?;
        let mut root = object(read)?;
        let mut worker = object(required(&mut root, "worker")?)?;
        let program = PathBuf::from(text(required(&mut worker, "program")?)?);
        let args = worker
            .remove("args")
            .unwrap_or_else(|| Value::Array(vec![]));
        let Value::Array(args) = args else {
            return Err(invalid());
        };
        let args = args
            .into_iter()
            .map(|arg| text(arg).map(OsString::from))
            .collect::<Result<Vec<_>>>()?;
        let env = object(
            worker
                .remove("env")
                .unwrap_or_else(|| Value::Object(Object::new())),
        )?
        .into_iter()
        .map(|(key, value)| {
            if key.is_empty() || key.contains(['=', '\0']) {
                return Err(invalid());
            }
            Ok((key.into(), OsString::from(text(value)?)))
        })
        .collect::<Result<Vec<_>>>()?;
        no_extra(&worker)?;
        let resources = text(required(&mut root, "resources")?)?;
        let harness: Harness =
            serde_json::from_value(required(&mut root, "harness")?).map_err(|_| invalid())?;
        if ![
            program.as_path(),
            Path::new(&resources),
            Path::new(&harness.sdk),
            Path::new(&harness.profile),
        ]
        .iter()
        .all(|p| p.is_absolute() && !p.as_os_str().as_encoded_bytes().contains(&0))
        {
            return Err(Failure::usage(
                "config program, resources, SDK and profile paths must be absolute",
            ));
        }
        let readiness = match root.remove("readiness") {
            Some(value) => {
                serde_json::from_value::<Vec<RouteProbe>>(value).map_err(|_| invalid())?
            }
            None => Vec::new(),
        };
        if readiness.len() > MAX_DOCTOR_ROUTES
            || readiness.iter().any(|entry| {
                entry
                    .binary
                    .as_deref()
                    .is_some_and(|path| !Path::new(path).is_absolute() || path.contains('\0'))
            })
        {
            return Err(invalid());
        }
        let mut values = object(
            root.remove("limits")
                .unwrap_or_else(|| Value::Object(Object::new())),
        )?;
        no_extra(&root)?;
        let defaults = Limits::default();
        // Cap operator-configured buffers and timeouts as well as providing runner defaults.
        let max_workers = number(&mut values, "max_workers", 2, 16, 1)? as usize;
        let mut millis = |key, default: Duration| {
            number(&mut values, key, default.as_millis() as u64, 60_000, 0)
                .map(Duration::from_millis)
        };
        let limits = Limits {
            start_timeout: millis("start_timeout_ms", defaults.start_timeout)?,
            stop_grace: millis("stop_grace_ms", defaults.stop_grace)?,
            exit_grace: millis("exit_grace_ms", defaults.exit_grace)?,
            termination_grace: millis("termination_grace_ms", defaults.termination_grace)?,
            stderr_bytes: number(
                &mut values,
                "stderr_bytes",
                defaults.stderr_bytes as u64,
                1_048_576,
                0,
            )? as usize,
            outbound_messages: number(
                &mut values,
                "outbound_messages",
                defaults.outbound_messages as u64,
                32,
                1,
            )? as usize,
            inbound_messages: number(
                &mut values,
                "inbound_messages",
                defaults.inbound_messages as u64,
                128,
                1,
            )? as usize,
        };
        no_extra(&values)?;
        Ok(Self {
            program,
            args,
            env,
            resources,
            harness,
            max_workers,
            limits,
            readiness,
        })
    }

    pub fn carries_env_value(&self, text: &str) -> bool {
        self.env
            .iter()
            .filter_map(|(_, value)| value.to_str())
            .filter(|value| !value.is_empty())
            .any(|value| {
                if value.len() >= 4 {
                    text.contains(value)
                } else {
                    text == value
                }
            })
    }

    pub fn program_present(&self) -> bool {
        self.program.is_file()
    }

    pub fn spec(&self, cwd: PathBuf, state: &Path) -> WorkerSpec {
        WorkerSpec {
            program: self.program.clone(),
            args: self.args.clone(),
            cwd,
            env: self
                .env
                .iter()
                .map(|(key, value)| {
                    let value = if value == "{session_state}" {
                        state.as_os_str().to_owned()
                    } else {
                        value.clone()
                    };
                    (key.clone(), value)
                })
                .collect(),
        }
    }
}

fn invalid() -> Failure {
    Failure::usage("invalid engine config")
}

fn object(value: Value) -> Result<Object> {
    let Value::Object(value) = value else {
        return Err(invalid());
    };
    Ok(value)
}

fn text(value: Value) -> Result<String> {
    let Value::String(value) = value else {
        return Err(invalid());
    };
    if value.contains('\0') {
        return Err(invalid());
    }
    Ok(value)
}

fn required(map: &mut Object, key: &str) -> Result<Value> {
    map.remove(key).ok_or_else(invalid)
}

fn no_extra(map: &Object) -> Result<()> {
    if map.is_empty() {
        Ok(())
    } else {
        Err(Failure::usage("unknown key in engine config"))
    }
}

fn number(values: &mut Object, key: &str, default: u64, max: u64, min: u64) -> Result<u64> {
    let Some(raw) = values.remove(key) else {
        return Ok(default);
    };
    raw.as_u64()
        .filter(|n| (min..=max).contains(n))
        .ok_or_else(invalid)
}
