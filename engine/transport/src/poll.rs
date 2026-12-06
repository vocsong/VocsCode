use std::thread;
use std::time::Duration;

use vocs_engine_protocol::{EventLine, Operation, ReplyBody, Request, RequestBody, Version};

use crate::{ClientTransport, Error, Frame};

/// Pull one page at a time. A gap leaves the cursor unchanged; obtain an authorized
/// snapshot and start a new poller at its high-water mark.
pub struct EventPoller {
    after_seq: u64,
    interval: Duration,
    started: bool,
}

impl EventPoller {
    pub fn new(after_seq: u64, interval: Duration) -> Self {
        Self {
            after_seq,
            interval: interval.clamp(Duration::from_millis(25), Duration::from_secs(2)),
            started: false,
        }
    }

    pub fn cursor(&self) -> u64 {
        self.after_seq
    }

    /// `timeout` bounds the request/reply exchange, not the sleep before subsequent polls.
    pub fn poll(
        &mut self,
        client: &impl ClientTransport,
        grant: &str,
        session_id: &str,
        request_id: String,
        timeout: Duration,
    ) -> Result<Vec<EventLine>, Error> {
        if self.started {
            thread::sleep(self.interval);
        }
        self.started = true;
        let reply = client.send(
            &Frame {
                grant: grant.into(),
                request: serde_json::value::to_raw_value(&Request {
                    v: Version,
                    request_id: request_id.clone(),
                    body: RequestBody {
                        intent_id: None,
                        operation: Operation::SessionEvents {
                            session_id: session_id.into(),
                            after_seq: self.after_seq,
                        },
                    },
                })
                .map_err(|_| Error::MalformedFrame)?,
            },
            Some(&request_id),
            timeout,
        )?;
        let events = match reply.result {
            ReplyBody::Events { events } => events,
            ReplyBody::Error { code, .. } => return Err(Error::Rejected(code)),
            _ => return Err(Error::UnexpectedReply),
        };
        if reply.request_id != request_id {
            return Err(Error::ReplyMismatch);
        }
        let mut cursor = self.after_seq;
        let mut page = Vec::new();
        for event in events {
            if event.session_id != session_id {
                return Err(Error::UnexpectedReply);
            }
            if event.seq <= cursor {
                continue;
            }
            if cursor.checked_add(1) != Some(event.seq) {
                return Err(Error::CursorGap);
            }
            cursor = event.seq;
            page.push(event);
        }
        self.after_seq = cursor;
        Ok(page)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    use vocs_engine_protocol::{ActorView, Object, Reply};

    struct Source(Mutex<[(u64, Vec<u64>); 2]>, bool);
    impl ClientTransport for Source {
        fn send(&self, frame: &Frame, _: Option<&str>, _: Duration) -> Result<Reply, Error> {
            let Operation::SessionEvents {
                session_id,
                after_seq,
            } = &Request::decode(frame.request.get().as_bytes())
                .unwrap()
                .body
                .operation
            else {
                panic!("expected event query");
            };
            let mut pages = self.0.lock().unwrap();
            let (cursor, seqs) = pages.iter_mut().find(|(_, seqs)| !seqs.is_empty()).unwrap();
            assert_eq!(after_seq, cursor);
            Ok(Reply {
                v: Version,
                request_id: Request::decode(frame.request.get().as_bytes())
                    .unwrap()
                    .request_id,
                result: ReplyBody::Events {
                    events: seqs
                        .drain(..)
                        .map(|seq| EventLine {
                            v: Version,
                            session_id: if self.1 {
                                "other".into()
                            } else {
                                session_id.clone()
                            },
                            seq,
                            revision: 0,
                            ts_ms: 0,
                            actor: ActorView::Engine { id: () },
                            kind: "fixture".into(),
                            data: Object::new(),
                        })
                        .collect(),
                },
            })
        }
    }

    #[test]
    fn rejects_another_sessions_events_without_advancing() {
        let source = Source(Mutex::new([(10, vec![11]), (10, vec![])]), true);
        let mut poller = EventPoller::new(10, Duration::ZERO);
        assert_eq!(
            poller
                .poll(
                    &source,
                    "fixture",
                    "session",
                    "one".into(),
                    Duration::from_secs(1)
                )
                .err(),
            Some(Error::UnexpectedReply)
        );
        assert_eq!(poller.cursor(), 10);
    }

    #[test]
    fn caps_large_intervals_at_two_seconds() {
        assert_eq!(
            EventPoller::new(0, Duration::MAX).interval,
            Duration::from_secs(2)
        );
    }

    #[test]
    fn resumes_deduplicates_and_stops_at_a_gap() {
        let source = Source(
            Mutex::new([(10, vec![10, 11, 11, 12]), (12, vec![13, 15])]),
            false,
        );
        let timeout = Duration::from_secs(1);
        let mut poller = EventPoller::new(10, Duration::ZERO);
        let events = poller
            .poll(&source, "fixture", "session", "first".into(), timeout)
            .unwrap();
        assert_eq!(events.iter().map(|e| e.seq).collect::<Vec<_>>(), [11, 12]);
        let start = std::time::Instant::now();
        assert_eq!(
            poller
                .poll(&source, "fixture", "session", "second".into(), timeout)
                .err(),
            Some(Error::CursorGap)
        );
        assert!(start.elapsed() >= Duration::from_millis(25));
        assert_eq!(poller.cursor(), 12);
    }
}
