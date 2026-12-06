use std::fs;
use std::path::PathBuf;
use std::thread;
use std::time::{Duration, Instant};

use vocs_engine_protocol::{Operation, Reply, ReplyBody, Request, RequestBody, Version};

use crate::{ClientTransport, EngineTransport, Error, Frame, PrivateDir};

pub(crate) const TIMEOUT: Duration = Duration::from_secs(10);

pub(crate) struct Fixture(pub(crate) PathBuf);

impl Fixture {
    pub(crate) fn new() -> Self {
        let mut random = [0_u8; 16];
        getrandom::fill(&mut random).unwrap();
        let dir = std::env::current_dir().unwrap().join(format!(
            ".transport-test-{:032x}",
            u128::from_ne_bytes(random)
        ));
        drop(PrivateDir::create(&dir).expect("private test directory"));
        Self(dir)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).expect("remove private test directory");
    }
}

pub(crate) fn frame(id: impl Into<String>) -> Frame {
    Frame {
        grant: "fixture-grant".into(),
        request: Request {
            v: Version,
            request_id: id.into(),
            body: RequestBody {
                intent_id: None,
                operation: Operation::EngineInfo {},
            },
        },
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
                        let actual = client.send(&frame(id), TIMEOUT).unwrap();
                        assert!(actual == expected, "reply was not for this request");
                    })
                })
                .collect();
            for _ in 0..count {
                let request = until(|| engine.take().unwrap());
                assert!(request.grant == "fixture-grant", "grant was not preserved");
                let id = &request.request.request_id;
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
            client.send(&frame("absent"), timeout).err(),
            Some(Error::TimedOut)
        );
        assert!(start.elapsed() >= timeout);
    }

    pub(super) fn mismatch(client: impl ClientTransport, mut engine: impl EngineTransport) {
        thread::scope(|scope| {
            let waiter = scope.spawn(move || client.send(&frame("own-id"), TIMEOUT).unwrap());
            let _ = until(|| engine.take().unwrap());
            assert_eq!(
                engine.reply(&reply("other-id", "wrong")),
                Err(Error::ReplyMismatch)
            );
            engine.reply(&reply("own-id", "right")).unwrap();
            assert!(waiter.join().unwrap() == reply("own-id", "right"));
        });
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
    let running = first.engine().unwrap();
    assert_eq!(second.engine().err(), Some(Error::EngineAlreadyRunning));
    drop(running);
    assert!(second.engine().is_ok());
}
