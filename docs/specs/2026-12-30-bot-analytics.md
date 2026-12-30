# Vocs Bots in desktop Analytics

Status: approved · 2026-12-30

Bot sessions already contribute to Analytics. Owners need to identify their share without adding those counters twice or relying on jobs still being open.

## Settled decisions
1. Attribute by the session's stable bot ID and chat or job role at ingestion. Use the observed harness and model, not the bot's current defaults.
2. Keep existing Analytics totals, dates, pricing and consent rules authoritative. Bot figures are a subset, never another input to totals.
3. Preserve local attribution after cleanup. Recover only dimensions supported by explicit retained evidence. Explain missing coverage.

Defaults: desktop-only Bots section; resolve names locally when available, otherwise show a stable anonymous label. Do not extend the synced snapshot.

## Behaviour
- A1 (S1): Given direct messages, check-ins and automatic updates, count each actual chat turn once. A skipped check-in or queued message alone contributes no turn. Primary and additional job sessions belong to Jobs. Never add inclusive subagent spend a second time.
- A2 (S1): Replay cumulative updates and transcript items across restart, retry, resume and cleanup. Replayed evidence adds nothing; distinct attempts retain their own outcomes. A failed or interrupted turn retains reported usage. Do not infer failure from silence.
- A3 (S1): Mix ordinary sessions and bots across dates, harnesses and model changes. Overall totals match the existing counters exactly. Separate reported zero from unavailable tokens or cost and mark partial sums. Keep unknown dimensions unknown. Historical session totals alone cannot establish daily usage.
- A4 (S1): With sync off and on, no new data leaves the device. No prompt, path, secret or account data in new attribution. Existing snapshot consumers and untagged records still work.
- A5 (S2): In desktop Analytics isolate all bots or one bot, chat or jobs, runtime/model and date. Show turns, tokens, cost, supported outcomes and gaps, including empty results. Returning to ordinary Analytics restores the unfiltered view.

## Test seams
Use deterministic normalized event and adapter fixtures for Claude, Pi and Antigravity, including incomplete reports. Reopen persisted Analytics after removing job metadata; compare totals and outcomes before and after replay. Check snapshot serialization and opt-in against existing fixtures. Exercise filters in actual Electron with synthetic data and save screenshots. These checks do not establish live provider billing.

## Prior art
SessionManager dispatches cumulative usage and terminal turns separately. AnalyticsStore tracks cumulative deltas and freezes earlier runtime slices. The retained execution log matches transcript IDs but drops all-zero usage facts. Desktop and web share Analytics navigation; snapshot projection explicitly selects fields.

## Slices
| ID | Depends on | Owns | Acceptance | Layers |
| --- | --- | --- | --- | --- |
| S1 | — | `src/main/analytics*.ts`, shared local usage/report types and store, adapter and sync tests | A1–A4 | L0/L1 + policy-selected checks |
| S2 | S1 local report | `src/renderer/src/components/analytics/`, desktop integration and Electron tests | A5 and integrated A1–A5 | L0/L1/L2 |

- [x] S1 Prove local attribution, replay safety and privacy.
- [x] S2 Show the breakdown and verify the combined change in Electron.

## Coverage limits

The desktop index uses the original session tag, not project or title heuristics. Without a surviving tag, pre-upgrade work remains in ordinary Analytics only. Retained live turns with stable IDs can recover a date and runtime. Remaining historical counters are undated; zeros in old, padded counters are not proof of free work. Terminal reports can supply missing amounts without modifying the existing ledger. Where the runtime supplies neither a terminal nor usage, no outcome or price is invented.

## Out of scope
Vox Bot, provider billing reconciliation, new telemetry, live accounts, prompt changes, runtime selection and capacity policy. Keep the related bot branches separate.
