# Windows local CLI and stdio MCP (preview)

A read-only preview against the running Vocs Code desktop, from a source checkout. Usage:
`node scripts/vocs-code.mjs --help`. Suites: `tests/local-control*.test.ts`. The
[remote HTTPS MCP](CONTROL-MCP.md) is separate.

## Try it

1. In the repository, run `npm ci --include=dev` and `npm run dev`. Open a project folder and
   create an ordinary session, or use an existing one.
2. In **Settings → Remote access → Local CLI & MCP discovery**, select the projects, read and
   acknowledge what is shared, and click **Enable grant**. Copy the target descriptor from the
   desktop profile you actually want to control.
3. Pass the descriptor as `--target` to the CLI, or to `mcp serve --stdio` in a local MCP client.
   Copy a new descriptor after a restart or a grant replacement.

## Limits of the grant

- All programs running with the same Windows user's access share the local grant if they can
  reach the endpoint. This is not isolation from malicious software running as that user or as a
  Windows administrator, and it is not a sandbox for a coding harness.
- Keep approval scopes small, and do not expose the stdio process through a remote bridge.
- PowerShell policy can refuse the native helper. The preview fails closed; do not override that
  policy.

## Separate-account qualification (manual)

A restricted token is **not a second Windows account**. In an authorized lab, use two existing
standard accounts with distinct user SIDs (`whoami /user`) and a synthetic project:

1. Confirm each account can run the preview against its own desktop.
2. Keep the first desktop running while the second account runs `status --json` with the first
   desktop's descriptor: require a nonzero exit and empty stdout.
3. Repeat the same call as the first account and require success.
4. Revoke both test grants.

A closed desktop, an unreadable checkout or a blocked PowerShell helper is not a valid negative
result. Separate-account and SMB denial, installed CLI distribution and remote OAuth are not
covered by the offline suites. Do not change SMB, firewall or PowerShell policy to run them.
