# Shared Connectors library

Status: design approved · 2026-12-29 · [implementation evidence and limits](../CONNECTORS.md)

People should be able to find a service by what it does, connect it once and see where it works. A connector is a guided way to configure an MCP server, not a second tool system.

## Settled decisions

1. Open on Browse, with Connected and Advanced alongside it. Keep existing navigation targets, project controls, built-ins, manual setup and Vox Bot.
2. Ship reviewed recipes with local icons, publisher, dated primary source, transport, authentication, prerequisites and permissions. Count distinct usable integrations only. Prefer hosted HTTPS; never run registry-supplied commands or load remote icons. Registry discovery is research input, not automatic publication.
3. Default to Vocs Code global scope. Resolve per working directory using existing enablement and precedence. Never write shared configuration into provider stores. Sharing a provider entry requires explicit review; block collisions and require fresh authorization where credentials cannot transfer safely.
4. Use supported browser authorization or validated minimum inputs. Keep credentials in established protected storage and out of logs, renderer readbacks and exported files. Do not offer a recipe if its auth cannot be supported safely.
5. Distinguish configured, tested and available to a runtime. Refresh capable clients; name any restart, reconnect, policy restriction or unsupported transport. Removal stops app-managed access, not independently configured provider access.

## Behaviour and test seams

The lead owns each acceptance check. Run repository static and unit checks plus the following fixture and Electron proofs. Fixtures cannot establish live vendor availability.

| ID | Starting state and action | Observable result and seam |
| --- | --- | --- |
| A | Open clean settings offline, filter by task and category | Catalog validation checks unique IDs, evidence, fixed destinations and required fields. Electron shows matching cards, source and clear empty state without installs or account traffic. |
| B | Cancel, reject invalid input, then authorize a fixture and test | Controlled MCP client discovers and calls a harmless tool. Denial, expired authorization and unavailable service yield actionable errors without secret canaries in settings, logs or readbacks. Reconnect and remove clear stale state. |
| C | Seed provider-only entries and same-name conflicts | Explicit sharing creates only the reviewed shared entry. Cancel and conflict leave provider files byte-identical. Existing manual, Vox, built-in, refresh and test paths remain reachable. |
| D | Enable a fixture globally; vary project overrides, worktrees and restrictions | Exercise actual dispatch for sessions, agents, jobs and bots across adapters including Cursor. Record discovery, call, disable and removal at runtime boundaries; assert no forbidden tools or approval changes. Show exceptions rather than inferring support from settings. |
| E | Navigate with keyboard at narrow and wide sizes | Electron verifies focus, labels, usable actions without clipping, setup through management and removal. Capture both layouts and publish the verified count and runtime matrix. |

## Prior art

Reuse effective MCP resolution, native MCP OAuth, Hub credential isolation, connection testing, server forms and project enablement. Follow the [glossary](../GLOSSARY.md).

## Slices

- [ ] S1 — A: reviewed catalog and schema tests (`src/shared/`, `tests/`), L0–L1.
- [ ] S2 — D: runtime delivery and lifecycle (`src/main/harness/`, `src/main/mcp/`, runtime fixtures), L0–L2. Independent of S1.
- [ ] S3 — B/C: guided setup and opt-in sharing (`src/main/handlers/`, preload, shared contracts and credential tests), after S1/S2, L0–L2.
- [ ] S4 — A–E: library, management, compatibility, integrated proof and screenshots (`src/renderer/`, Electron tests and docs), after S3, L0–L2. Lead owns final acceptance.

## Out of scope

Live account operations, unattended installs, external configuration rewrites, new runtime dependencies and changes to approval policy.

## Open

No unresolved product decisions. Source eligibility and adapter support require evidence before inclusion.
