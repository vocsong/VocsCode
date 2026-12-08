use std::{
    fs,
    path::{Path, PathBuf},
};

use serde_json::{Value, json};

pub struct Probes {
    pub preload: PathBuf,
    worker: PathBuf,
    pi: PathBuf,
}

impl Probes {
    pub fn prepare(root: &Path, extensions: &Path) -> Self {
        let worker = root.join("worker-probe");
        let pi = root.join("pi-probe");
        fs::create_dir(&worker).unwrap();
        fs::create_dir(&pi).unwrap();
        let common = root.join("probe.cjs");
        fs::write(&common, include_str!("probe.cjs")).unwrap();
        let preload = root.join("probe-worker.cjs");
        fs::write(
            &preload,
            format!("require({}).install({});\n", json!(common), json!(worker)),
        )
        .unwrap();
        fs::write(
            extensions.join("probe-pi.js"),
            format!(
                r#"
            import {{ createRequire }} from 'node:module';
            createRequire(import.meta.url)({}).install({});
            export default function () {{}}
        "#,
                json!(common),
                json!(pi)
            ),
        )
        .unwrap();
        Self {
            preload,
            worker,
            pi,
        }
    }

    pub fn markers(&self) -> [Value; 2] {
        [&self.worker, &self.pi].map(|dir| {
            let marker: Value =
                serde_json::from_slice(&fs::read(dir.join("installed.json")).unwrap_or_else(
                    |error| panic!("{} did not install its probe: {error}", dir.display()),
                ))
                .unwrap();
            assert_eq!(
                marker["hooks"],
                json!([
                    "net.Socket.prototype.connect",
                    "tls.connect",
                    "dns.lookup",
                    "dns.promises.lookup",
                    "globalThis.fetch"
                ]),
                "Node 22 must install all the network hooks"
            );
            marker
        })
    }

    pub fn live_processes(&self) -> ObservedProcesses {
        let [worker_marker, pi_marker] = self.markers();
        let worker = Identity::live("Node worker", &worker_marker);
        let pi = Identity::live("Pi child", &pi_marker);
        assert_ne!(worker.pid, pi.pid);
        ObservedProcesses([worker, pi])
    }

    pub fn assert_no_outbound(&self) {
        for (label, dir) in [("Node worker", &self.worker), ("Pi child", &self.pi)] {
            let calls = fs::read_to_string(dir.join("network.ndjson"))
                .expect("network log created at install");
            let mut canaries = Vec::new();
            for line in calls.lines() {
                let call: Value =
                    serde_json::from_str(line).expect("one observed network call per line");
                if call["canary"] == true {
                    canaries.push((
                        call["api"].as_str().unwrap_or_default().to_owned(),
                        call["local"] == false,
                    ));
                    continue;
                }
                assert_eq!(
                    call["local"], true,
                    "{label} attempted outbound network via {}",
                    call["api"]
                );
            }
            // An empty log must not pass: the probe's canary calls to a non-loopback address are
            // recorded and classified as outbound, which proves the hooks would catch a real one.
            assert_eq!(
                canaries,
                [
                    ("net.Socket.prototype.connect".to_owned(), true),
                    ("dns.lookup".to_owned(), true),
                ],
                "{label} probe must record its non-loopback canaries as outbound"
            );
        }
    }
}

struct Identity {
    label: &'static str,
    pid: u32,
    start: u64,
}

impl Identity {
    fn live(label: &'static str, marker: &Value) -> Self {
        let pid = u32::try_from(marker["pid"].as_u64().unwrap()).unwrap();
        let start = marker["start"]
            .as_str()
            .expect("recorded process start time")
            .parse::<u64>()
            .unwrap();
        assert!(pid > 0 && start > 0);
        assert_eq!(
            process_start(pid),
            Some(start),
            "{label} must be live while the writer is live"
        );
        Self { label, pid, start }
    }
}

pub struct ObservedProcesses([Identity; 2]);

impl ObservedProcesses {
    pub fn assert_gone(&self, after: &str) {
        for process in &self.0 {
            assert_ne!(
                process_start(process.pid),
                Some(process.start),
                "{} (PID {}) still present after {after}",
                process.label,
                process.pid
            );
        }
    }
}

#[cfg(windows)]
fn process_start(pid: u32) -> Option<u64> {
    // An exiting process can still be listed with no readable start time. Wait briefly for it to
    // disappear; a listed process whose start time stays unreadable is never reported as gone.
    for _ in 0..40 {
        let result = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &format!(
                "$ErrorActionPreference = 'Stop'; $p = Get-Process | Where-Object Id -eq {pid}; if ($p) {{ if ($p.StartTime) {{ $p.StartTime.ToUniversalTime().ToFileTimeUtc() }} else {{ 'NOSTART' }} }}; exit 0"
            )])
            .output().expect("observe Windows process creation time");
        assert!(
            result.status.success(),
            "process probe for {pid} ({}): {}",
            result.status,
            String::from_utf8_lossy(&result.stderr)
        );
        match std::str::from_utf8(&result.stdout).unwrap().trim() {
            "" => return None,
            "NOSTART" => std::thread::sleep(std::time::Duration::from_millis(50)),
            start => return Some(start.parse().unwrap()),
        }
    }
    panic!("process {pid} is listed but its start time cannot be read")
}

#[cfg(target_os = "linux")]
fn process_start(pid: u32) -> Option<u64> {
    let stat = match fs::read(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(error) => panic!("observe Linux process creation time for PID {pid}: {error}"),
    };
    Some(
        std::str::from_utf8(stat.rsplit(|b| *b == b')').next().unwrap())
            .unwrap()
            .split_whitespace()
            .nth(19)
            .unwrap()
            .parse()
            .unwrap(),
    )
}
