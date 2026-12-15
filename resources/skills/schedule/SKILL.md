---
name: schedule
description: Manage interval, daily or one-shot prompts in a Pi session.
---

# Schedule routines

`schedule` saves a routine that sends a user message to this Pi session, queued as a follow-up if busy. **Each run costs a turn and tokens.** Never schedule unattended destructive or irreversible work. This grants no permissions: session permissions and approvals apply every turn.

Use `action: add`, a short `name`, the exact `prompt` (what to check and report) and exactly one timing option:

- `every: "15m"` — repeat at intervals of 1 minute to 24 hours.
- `at: "09:00"` — daily at local time (24-hour clock).
- `in: "45m"` — run once after a delay (`s` seconds, `m` minutes, `h` hours), then disappear.

Prefer one-shots for single reminders. Use the longest suitable interval so runs finish without piling up. Timers run only while the session runs. On load, missed repeats skip ahead and expired one-shots drop without replay.

List with `/schedule` (no model turn) or `action: list`. Use the routine ID with `action: pause`, `action: resume` or `action: remove`. Stopping never cancels sent or queued prompts.
