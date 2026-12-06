//! Transport-agnostic reducer for the headless pilot. No I/O, processes or credentials.
//!
//! The caller must authenticate each client before constructing its access capabilities
//! and atomically persist each successful state transition before dispatching effects.
//! This crate is not an authorization endpoint, journal, or runner.

pub mod journal;

pub const PROTOCOL_VERSION: u16 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionKind {
    Bot,
    Job,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Idle,
    Admitted,
    Running,
    AwaitingApproval,
    StopRequested,
    Completed,
    Failed,
    Cancelled,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Allow,
    Deny,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Access {
    pub view: bool,
    pub control: bool,
    pub approve: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    TakeControl,
    Start,
    Stop,
    Decide {
        approval_id: u64,
        decision: Decision,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Request {
    pub version: u16,
    pub intent: u64,
    pub expected_generation: u64,
    pub expected_revision: u64,
    pub command: Command,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    ControlChanged {
        client: u64,
        generation: u64,
    },
    TurnAdmitted {
        attempt: u64,
    },
    WorkerStarted {
        attempt: u64,
    },
    ApprovalRequested {
        attempt: u64,
        approval_id: u64,
    },
    ApprovalDecided {
        approval_id: u64,
        decision: Decision,
    },
    StopRequested {
        attempt: u64,
    },
    WorkerFinished {
        attempt: u64,
        outcome: Outcome,
    },
    RecoveryRequired {
        attempt: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub revision: u64,
    pub event: Event,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Receipt {
    pub revision: u64,
    pub generation: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Admission {
    pub receipt: Receipt,
    /// False on an exact retry. Never dispatch a worker on a duplicate receipt.
    pub is_new: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    UnsupportedVersion,
    Unauthorized,
    IntentConflict,
    RevisionConflict,
    StaleController,
    InvalidState,
    InvalidApproval,
    StaleAttempt,
}

#[derive(Debug, Clone)]
struct Recorded {
    client: u64,
    request: Request,
    receipt: Receipt,
}

#[derive(Debug, Clone)]
pub struct Session {
    pub kind: SessionKind,
    state: State,
    revision: u64,
    generation: u64,
    controller: Option<u64>,
    attempt: u64,
    last_approval: u64,
    pending: Option<u64>,
    events: Vec<Entry>,
    receipts: Vec<Recorded>,
}

impl Session {
    pub fn new(kind: SessionKind) -> Self {
        Self {
            kind,
            state: State::Idle,
            revision: 0,
            generation: 0,
            controller: None,
            attempt: 0,
            last_approval: 0,
            pending: None,
            events: Vec::new(),
            receipts: Vec::new(),
        }
    }

    pub fn state(&self) -> State {
        self.state
    }
    pub fn revision(&self) -> u64 {
        self.revision
    }
    pub fn generation(&self) -> u64 {
        self.generation
    }
    pub fn pending_approval(&self) -> Option<u64> {
        self.pending
    }

    pub fn events_after(&self, access: Access, cursor: u64) -> Result<&[Entry], Error> {
        if !access.view {
            return Err(Error::Unauthorized);
        }
        if cursor > self.revision {
            return Err(Error::RevisionConflict);
        }
        let i = self
            .events
            .partition_point(|entry| entry.revision <= cursor);
        Ok(&self.events[i..])
    }

    pub fn submit(
        &mut self,
        client: u64,
        access: Access,
        request: Request,
    ) -> Result<Admission, Error> {
        if request.version != PROTOCOL_VERSION {
            return Err(Error::UnsupportedVersion);
        }
        if !access.view {
            return Err(Error::Unauthorized);
        }
        if let Some(old) = self
            .receipts
            .iter()
            .find(|old| old.client == client && old.request.intent == request.intent)
        {
            if old.request != request {
                return Err(Error::IntentConflict);
            }
            return Ok(Admission {
                receipt: old.receipt,
                is_new: false,
            });
        }

        let event = match request.command {
            Command::TakeControl => {
                if !access.control {
                    return Err(Error::Unauthorized);
                }
                if request.expected_generation != self.generation {
                    return Err(Error::StaleController);
                }
                self.require_revision(request.expected_revision)?;
                Event::ControlChanged {
                    client,
                    generation: self.generation + 1,
                }
            }
            Command::Decide {
                approval_id,
                decision,
            } => {
                if !access.approve {
                    return Err(Error::Unauthorized);
                }
                self.require_revision(request.expected_revision)?;
                if self.state != State::AwaitingApproval || self.pending != Some(approval_id) {
                    return Err(Error::InvalidApproval);
                }
                Event::ApprovalDecided {
                    approval_id,
                    decision,
                }
            }
            Command::Start | Command::Stop => {
                if !access.control {
                    return Err(Error::Unauthorized);
                }
                if self.controller != Some(client) || self.generation != request.expected_generation
                {
                    return Err(Error::StaleController);
                }
                self.require_revision(request.expected_revision)?;
                match request.command {
                    Command::Start
                        if matches!(
                            self.state,
                            State::Idle | State::Completed | State::Failed | State::Cancelled
                        ) =>
                    {
                        Event::TurnAdmitted {
                            attempt: self.attempt + 1,
                        }
                    }
                    Command::Stop
                        if matches!(
                            self.state,
                            State::Admitted | State::Running | State::AwaitingApproval
                        ) =>
                    {
                        Event::StopRequested {
                            attempt: self.attempt,
                        }
                    }
                    _ => return Err(Error::InvalidState),
                }
            }
        };
        self.apply(event);
        let receipt = Receipt {
            revision: self.revision,
            generation: self.generation,
        };
        self.receipts.push(Recorded {
            client,
            request,
            receipt,
        });
        Ok(Admission {
            receipt,
            is_new: true,
        })
    }

    pub fn worker_started(&mut self, attempt: u64) -> Result<(), Error> {
        self.require_attempt(attempt)?;
        if self.state != State::Admitted {
            return Err(Error::InvalidState);
        }
        self.apply(Event::WorkerStarted { attempt });
        Ok(())
    }

    pub fn worker_approval(&mut self, attempt: u64) -> Result<u64, Error> {
        self.require_attempt(attempt)?;
        if self.state != State::Running {
            return Err(Error::InvalidState);
        }
        let approval_id = self.last_approval + 1;
        self.apply(Event::ApprovalRequested {
            attempt,
            approval_id,
        });
        Ok(approval_id)
    }

    /// Call only with validated worker identity and terminal evidence, not a stop ACK.
    pub fn worker_finished(&mut self, attempt: u64, outcome: Outcome) -> Result<(), Error> {
        self.require_attempt(attempt)?;
        if !matches!(
            self.state,
            State::Running | State::AwaitingApproval | State::StopRequested | State::Unknown
        ) {
            return Err(Error::InvalidState);
        }
        self.apply(Event::WorkerFinished { attempt, outcome });
        Ok(())
    }

    /// Fence a restored nonterminal attempt when its original worker channel is unavailable.
    /// The old approval remains in the event history but is no longer actionable.
    pub fn worker_channel_lost(&mut self) {
        if matches!(
            self.state,
            State::Admitted | State::Running | State::AwaitingApproval | State::StopRequested
        ) {
            self.apply(Event::RecoveryRequired {
                attempt: self.attempt,
            });
        }
    }

    fn require_revision(&self, expected: u64) -> Result<(), Error> {
        if self.revision != expected {
            return Err(Error::RevisionConflict);
        }
        Ok(())
    }

    fn require_attempt(&self, attempt: u64) -> Result<(), Error> {
        if attempt == 0 || attempt != self.attempt {
            return Err(Error::StaleAttempt);
        }
        Ok(())
    }

    fn apply(&mut self, event: Event) {
        match event {
            Event::ControlChanged { client, generation } => {
                self.controller = Some(client);
                self.generation = generation;
            }
            Event::TurnAdmitted { attempt } => {
                self.attempt = attempt;
                self.state = State::Admitted;
            }
            Event::WorkerStarted { .. } => self.state = State::Running,
            Event::ApprovalRequested { approval_id, .. } => {
                self.last_approval = approval_id;
                self.pending = Some(approval_id);
                self.state = State::AwaitingApproval;
            }
            Event::ApprovalDecided { .. } => {
                self.pending = None;
                self.state = State::Running;
            }
            Event::StopRequested { .. } => {
                self.pending = None;
                self.state = State::StopRequested;
            }
            Event::WorkerFinished { outcome, .. } => {
                self.pending = None;
                self.state = match outcome {
                    Outcome::Completed => State::Completed,
                    Outcome::Failed => State::Failed,
                    Outcome::Cancelled => State::Cancelled,
                };
            }
            Event::RecoveryRequired { .. } => {
                self.pending = None;
                self.state = State::Unknown;
                self.controller = None;
                self.generation += 1;
            }
        }
        self.revision += 1;
        self.events.push(Entry {
            revision: self.revision,
            event,
        });
    }
}
