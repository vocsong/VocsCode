---
name: schedule
description: Set, inspect, pause, resume, or remove scheduled prompts in a Pi session. Use for recurring checks at an interval, daily work at a local time, or a one-shot reminder after a delay.
---

# Schedule routines

The `schedule` tool saves a routine: a prompt that wakes this Pi session as an ordinary user message. If Pi is busy, the prompt queues as a follow-up. **Each fire spends a real turn and real tokens.**

Use `schedule` with `action: add`, a short `name`, the exact `prompt`, and exactly one of:

- `every: "15m"` — repeat on an interval from one minute through 24 hours.
- `at: "09:00"` — repeat daily at that local time (24-hour clock).
- `in: "45m"` — fire once after a delay, then disappear. Delays accept seconds (`s`), minutes (`m`), or hours (`h`).

Pick the longest interval that meets the user's need. Leave enough time for each run to finish; a short interval can queue more work than the session can handle. Prefer a one-shot if the user needs only one reminder. Make the prompt specific about what to check and what to report.

Timers run only while the Pi session is running. Missed runs are not replayed: recurring routines skip to a future time and expired one-shots are dropped on load.

Use `/schedule` to inspect routines without a model turn, or use `schedule` with `action: list`. Use the routine's ID with `action: pause` to stop future fires temporarily, `action: resume` to re-arm it, or `action: remove` to delete it. Stopping a routine does not cancel a prompt already sent or queued.

Never schedule unattended destructive or irreversible work. This skill grants no permissions: the session's permission mode and normal approval path still apply on every turn.
