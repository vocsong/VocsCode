# Connectors

Open **Connectors (MCP)** in the sidebar or command palette. Browse by task or publisher. Connect shows the HTTPS destination, account requirement and requested scope. Confirm to run MCP initialization and tool discovery. No tool is called by setup. An empty or failed discovery does not add a server. Check your browser, workspace policy, network and provider limits before retrying.

**Connected** manages global definitions, not live session health. Edit & test opens the existing MCP form. **Advanced** keeps manual configuration, Vox Bot and provider files. Review one simple destination at a time before sharing. Arguments, inline credentials, custom paths and disabled entries require manual review instead. A shared copy is independent, not a two-way sync. Remove the global definition to stop offering it; revoke external account grants at the publisher.

## Reach and lifecycle

- Start a new session after changes. Running processes can retain tool lists and public/manual configurations. A global OAuth disable or removal closes the local forwarding endpoint. Disable or removal also forgets saved access. After restart or expiry choose **Restore** if a grant was saved, or **Reconnect** for a fresh browser sign-in. There is no automatic refresh or account activity at startup.
- **Remember on this computer** defaults off. It is offered for issuers advertising a refresh grant (all OAuth entries below except ClickUp). It requires the OS keychain and an actual refresh token from the publisher. Vocs Code never adds offline or broader scopes to get one. Without either prerequisite, access remains session-only. The main process uses the MCP SDK to restore only the pinned resource, scope, public client and token endpoint; rotated grants replace the prior encrypted record.
- The session manager uses the working checkout's `.mcp.json` and the project root's switches. An enabled repository override takes precedence; it does not inherit an account from a same-named global connector. Per-project switches apply when the next runtime starts.
- Claude uses SDK options; both Codex paths use session config; Pi uses its bridge; the native loop and Freehand use MCP clients. ACP agents, including Antigravity, need HTTP support. Cursor uses local SDK options on create/resume **only in Full Auto**, because there is no approval callback. Existing provider-owned tools can still exist independently. No provider file is rewritten.
- Project jobs use the same resolver. Conversation-only bots keep only their scoped tools. Pi child agents inherit MCP only when enabled in their definition. A bot's job does not gain the merge tool. This does not add tools to model probes or standalone third-party processes.
- Access tokens stay in main memory. Local clients receive a temporary loopback bearer, not the upstream grant. Treat runtime files containing local capabilities as sensitive. The broker handles Streamable HTTP POST responses and DELETE, not a standalone server-initiated GET event stream.

## Source review · 2026-12-29

The first-party MCP resources themselves are the sources, not registry descriptions. [Catalog](../src/shared/connectors.ts) fixes each publisher, endpoint and scope. All use Streamable HTTP. No packages, runtime registry downloads or external icons. Anonymous SDK initialize and tools/list returned the following counts; availability and rate limits can change.

| Publisher resource | Tools |
| --- | ---: |
| https://mcp.deepwiki.com/mcp | 3 |
| https://mcp.exa.ai/mcp | 2 |
| https://huggingface.co/mcp | 3 |
| https://mcp.context7.com/mcp | 2 |
| https://mcp.grep.app | 1 |
| https://learn.microsoft.com/api/mcp | 3 |
| https://docs.mcp.cloudflare.com/mcp | 2 |
| https://knowledge-mcp.global.api.aws | 5 |
| https://developers.openai.com/mcp | 5 |

For the following hosts, check `/mcp` against `/.well-known/oauth-protected-resource/mcp` (or root discovery) and `/.well-known/oauth-authorization-server`. Checked resource and issuer agreement, same-origin endpoints, public dynamic registration, S256 and advertised scopes. These are **metadata checks only**, not working-account certifications. Requires a provider account allowing registration and loopback redirects, and a bounded bearer grant within the requested scope. Broad scopes may permit writes.

| HTTPS host | Requested scope |
| --- | --- |
| mcp.cloudinary.com | media_analysis |
| mcp.fireflies.ai | askfred.read |
| mcp.beehiiv.com | read |
| mcp.notion.com | default |
| mcp.linear.app | read |
| mcp.clickup.com | read |
| mcp.wix.com | wix:account |
| mcp.intercom.com | mcp |
| mcp.amplitude.com | all:read |
| mcp.neon.tech | read |
| mcp.netlify.com | read |
| mcp.sentry.dev | org:read |
| mcp.retool.com | mcp:read |
| mcp.sanity.io | global |
| mcp.cloudflare.com | account:read |

## Evidence limits

The Electron fixture exercises keyboard browse, filtered setup, discovery and removal, plus explicit Cursor store sharing without changing the source. Runtime fixtures check all harness resolver paths, a controlled broker tool call, repository shadowing, disable and Cursor SDK options. They do not run real signed-in harnesses, production jobs or vendor OAuth grants. Do not treat catalog inclusion as proof of access.
