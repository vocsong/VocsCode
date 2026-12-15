# Remote controller MCP — first implementation slice

Design decisions, client contract and operator rules for remote MCP control of a desktop. Tools
and schemas: `src/shared/control.ts`. Desktop: `src/main/control/`. Relay:
`relay/src/control-*.ts`. Suites: `tests/control-*.test.ts`.

See the [original rollout plan](https://github.com/vocsong/VocsCode/blob/f809b44c8daed24772dc195b272b81a44128937b/docs/CONTROL-MCP-PLAN.md) for historical rationale. The owner decisions and activation gates below take precedence.

## Owner decisions

- Dots connects to a remote HTTPS MCP endpoint, not a local stdio process, and uses OAuth.
- The gateway is our own deployment on our Cloudflare account.
- The gateway may process readable prompts and results. This is not blind-cloud or
  Dots-to-desktop end-to-end encryption and must not be described as one. The retired
  browser-to-desktop E2E path ([RELAY.md](RELAY.md#retired-paired-browser-access)) is not reused:
  the gateway gets no browser identity keys, mirror keys or automatic transcript access.
- Multiple computers, each running its own Vocs Code, with selected projects and sessions on each.

## Boundaries

- The gateway is an API adapter, not another coding agent or scheduler. The desktop owns
  admission, execution receipts, transcripts and recovery; cloud metadata must not become an
  offline copy of project data.
- Browser sign-in authorizes consent, not MCP calls. OAuth delegates access to the gateway; it
  does not itself authorize local execution, and reusing GitHub-backed sign-in does not make a
  GitHub token an MCP access token. The cloud grant cannot exceed the desktop's local grant, and
  registering a computer alone grants a controller nothing.
- Resource-bound OAuth bearers identify an account and controller. Dots sharing a grant share its
  authority; a supplied Dot name cannot split or expand it.
- MCP bodies and results are not logged, cached or queued in cloud storage; no check enforces
  this yet. Durable cloud content storage would be a separate design and consent change.
- Never forward arbitrary MCP arguments to `HandlerRegistry.invoke` or accept client-supplied
  internal-routing headers. No check enforces this yet.
- A project grant is an API-resource boundary, **not an OS sandbox**. The selected harness keeps
  the access of its existing mode (ACP, for example, permits absolute reads outside its
  workspace), and a worktree is file separation, not isolation. Never substitute prompt
  instructions for enforcement, and do not promise stronger ceilings until they are independently
  enforced.

## MCP Hub discovery preview for Dots and Muse

The MCP Hub's upstream OAuth authority must derive and revalidate the relay account ID,
controller ID, exact `control:discover` scope and expiration before dispatch. Code:
`relay/src/entry.ts`, `relay/src/control-mcp.ts`, `tests/control-relay.test.ts`.

## Owner setup (after a separately approved rollout)

1. Connect each computer with Vocs in **Settings → MCP control → Vocs relay connection**. Keep its project
   folders in Vocs Code. Source checkouts and harness credentials stay on that computer.
2. Start OAuth from the controller client. On the consent page, copy both **Account ID** and
   **Controller ID** before completing consent.
3. On each native desktop, open **Settings → MCP control → External MCP control**. Enable
   external control, enter those IDs, and select projects, actions, a harness and a permission
   mode. Confirm the disclosure and save the grant. It covers **all ordinary sessions** in the
   selected projects, not one chosen session, for 30 days.
4. Discovery now returns only online, compatible computers with a matching local grant. A missing,
   offline, unapproved or older computer is not silently replaced by another target.

## Client contract

- Follow-up chat is another `sessions_send` on the same session with a **new intent key**. A retry
  of the same send keeps its original key, admission window, target and text. Never manufacture a
  new key because an acknowledgment was lost; a transient MCP request ID or a hash of the prompt
  is not a durable intent.
- An admission window admits new work for at most one hour. Existing receipts stay readable
  through a 24-hour retry grace. `tests/formal-control-journal-idempotency.test.ts` takes both
  durations from this line.
- `succeeded` does not mean tests or builds named in assistant prose were verified.
- Do not delete the journal (`control.json`) to recover a lost acknowledgment.

## Questions and approvals (not built)

All questions and security approvals are owner-only in this slice. Before any is delegated:

- `kind: 'question'` alone is not proof that a response is safe to delegate. Some questions are
  secret-bearing, and classification can originate from arbitrary extension UI methods. Never
  classify by searching the prompt for sensitive words.
- Secret inputs, unknown-origin requests, security approvals and requests that would authorize
  plan, delivery or grant changes stay owner-only. A typed question response cannot submit an
  arbitrary `ApprovalDecision` or edited tool input.
- Answer a question group atomically, with exact IDs, a revision and one winner against concurrent
  desktop and controller answers. Do not resume the harness after one answer from a required batch.
- A source that cannot meet that contract advertises observation or owner-action-needed only.

## Activation gates

Roll out disabled by default. No deployed gateway may infer authority from a desktop's older
browser remote capability. Rollback disables new admission and listeners, preserves local
receipts, transcripts and worktrees, and does not kill unrelated work.

Before activation: independently review the authorization boundary; qualify distributed OAuth
code, refresh and revocation plus edge abuse controls; qualify actual Dots OAuth, transport and
stable intent keys; run two real computers and projects through existing-session follow-ups,
disconnect and restart, revocation, wrong-resource denial and unaffected desktop work. Live
GitHub or provider tests, provisioning and production deployment each need separate
authorization; a merged document or `develop` PR is not deployment approval.
