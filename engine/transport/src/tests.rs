use std::fs;
use std::path::PathBuf;
use std::thread;
use std::time::{Duration, Instant};

use vocs_engine_protocol::{Operation, Reply, ReplyBody, Request, RequestBody, Version};

use crate::{ClientTransport, EngineTransport, Error, Frame, PrivateDir, Transport};

pub(crate) const TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) struct Fixture(pub(crate) PathBuf);

impl Fixture {
    pub(crate) fn new() -> Self {
        let mut random = [0_u8; 16];
        getrandom::fill(&mut random).unwrap();
        let dir = std::env::temp_dir().join(format!(
            ".transport-test-{:032x}",
            u128::from_ne_bytes(random)
        ));
        let result = PrivateDir::create(&dir);
        #[cfg(windows)]
        if matches!(&result, Err(crate::PrivacyError::NotPrivate)) {
            // Some test hosts deliberately grant helper accounts control of the user profile.
            let drive = std::env::var("SystemDrive").expect("Windows system drive");
            let fallback = PathBuf::from(format!("{drive}\\")).join(dir.file_name().unwrap());
            drop(PrivateDir::create(&fallback).expect("private test directory on system volume"));
            return Self(fallback);
        }
        drop(result.expect("private test directory"));
        Self(dir)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Err(error) = fs::remove_dir_all(&self.0) {
            if std::thread::panicking() {
                eprintln!("test directory cleanup failed: {error}");
            } else {
                panic!("test directory cleanup failed: {error}");
            }
        }
    }
}

pub(crate) fn frame(id: impl Into<String>) -> Frame {
    Frame {
        grant: "fixture-grant".into(),
        request: serde_json::value::to_raw_value(&Request {
            v: Version,
            request_id: id.into(),
            body: RequestBody {
                intent_id: None,
                operation: Operation::EngineInfo {},
            },
        })
        .unwrap(),
    }
}

pub(crate) fn reply(id: impl Into<String>, label: &str) -> Reply {
    Reply {
        v: Version,
        request_id: id.into(),
        result: ReplyBody::Info {
            engine_version: label.into(),
            transport: "fixture".into(),
            capabilities: Vec::new(),
        },
    }
}

pub(crate) fn until<T>(mut check: impl FnMut() -> Option<T>) -> T {
    let start = Instant::now();
    loop {
        if let Some(value) = check() {
            return value;
        }
        assert!(start.elapsed() < TIMEOUT, "fixture did not become ready");
        thread::sleep(Duration::from_millis(2));
    }
}

// Native IPC can use these cases unchanged with its own client and engine pair.
mod contract {
    use super::*;

    pub(super) fn exchange(
        client: impl ClientTransport,
        mut engine: impl EngineTransport,
        count: usize,
    ) {
        thread::scope(|scope| {
            let clients: Vec<_> = (0..count)
                .map(|n| {
                    let client = &client;
                    scope.spawn(move || {
                        let id = format!("request-{n}");
                        let expected = reply(&id, &id);
                        let actual = client.send(&frame(&id), Some(&id), TIMEOUT).unwrap();
                        assert!(actual == expected, "reply was not for this request");
                    })
                })
                .collect();
            for _ in 0..count {
                let request = until(|| engine.take().unwrap());
                assert!(request.grant == "fixture-grant", "grant was not preserved");
                let decoded = Request::decode(request.request.get().as_bytes()).unwrap();
                let id = &decoded.request_id;
                engine.reply(&reply(id, id)).unwrap();
            }
            for client in clients {
                client.join().unwrap();
            }
        });
    }

    pub(super) fn timeout(client: impl ClientTransport) {
        let timeout = Duration::from_millis(40);
        let start = Instant::now();
        assert_eq!(
            client.send(&frame("absent"), Some("absent"), timeout).err(),
            Some(Error::TimedOut)
        );
        assert!(start.elapsed() >= timeout);
    }

    pub(super) fn mismatch(client: impl ClientTransport, mut engine: impl EngineTransport) {
        thread::scope(|scope| {
            let waiter =
                scope.spawn(move || client.send(&frame("own-id"), Some("own-id"), TIMEOUT));
            let _ = until(|| engine.take().unwrap());
            engine.reply(&reply("other-id", "wrong")).unwrap();
            assert_eq!(waiter.join().unwrap().err(), Some(Error::ReplyMismatch));
        });
    }
    pub(super) fn exclusive(first: &impl Transport, second: &impl Transport) {
        let running = first.engine().unwrap();
        assert_eq!(second.engine().err(), Some(Error::EngineAlreadyRunning));
        drop(running);
        assert!(second.engine().is_ok());
    }
}

fn file_mailbox(fixture: &Fixture) -> crate::FileMailbox {
    crate::FileMailbox::open(PrivateDir::open(&fixture.0).unwrap()).unwrap()
}

#[test]
fn file_round_trip() {
    let fixture = Fixture::new();
    let mailbox = file_mailbox(&fixture);
    contract::exchange(mailbox.clone(), mailbox.engine().unwrap(), 1);
    assert_eq!(fs::read_dir(fixture.0.join("requests")).unwrap().count(), 0);
    assert_eq!(fs::read_dir(fixture.0.join("replies")).unwrap().count(), 0);
}

#[test]
fn file_concurrent_clients() {
    let fixture = Fixture::new();
    let mailbox = file_mailbox(&fixture);
    contract::exchange(mailbox.clone(), mailbox.engine().unwrap(), 24);
    assert_eq!(fs::read_dir(fixture.0.join("requests")).unwrap().count(), 0);
    assert_eq!(fs::read_dir(fixture.0.join("replies")).unwrap().count(), 0);
}

#[test]
fn file_mismatched_reply() {
    let fixture = Fixture::new();
    let mailbox = file_mailbox(&fixture);
    contract::mismatch(mailbox.clone(), mailbox.engine().unwrap());
}

#[test]
fn file_absent_engine() {
    let fixture = Fixture::new();
    contract::timeout(file_mailbox(&fixture));
}

#[test]
fn file_engine_is_exclusive() {
    let fixture = Fixture::new();
    let first = file_mailbox(&fixture);
    let second = file_mailbox(&fixture);
    contract::exclusive(&first, &second);
}
