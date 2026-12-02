# Conventions

Code, commit and repository conventions for Vocs Code. These moved out of `AGENTS.md`; the working
agreements stay there.

## Language and formatting

- TypeScript strict, ESM, 2-space indent, single quotes, semicolons; trailing commas are optional
  (most existing multi-line blocks omit them—match surrounding code rather than reformatting).
- Type-aware linting is enforced by Oxlint (`.oxlintrc.json`, `npm run lint`), alongside the
  per-file escape-hatch budget (`scripts/static-budget.mjs`) and import-graph guard
  (`scripts/check-imports.mjs`). Run `npm run lint:suggest` for diff-scoped determinism and ratchet
  suggestions on touched files.
- Text files are UTF-8 with LF endings and a final newline on every platform: `.gitattributes`
  (`* text=auto eol=lf`) overrides `core.autocrlf`, and `.editorconfig` carries the editor settings.
- `@shared/*` (main/renderer/web) and `@renderer/*` (renderer/web) aliases are configured in
  `electron.vite.config.ts` and the tsconfigs; prefer `@shared/*` over deep `../../../..` imports in
  new or edited renderer code.
- Comments and file headers are short and explanatory; match the existing terse style rather than
  narrating every line.
- Keep platform-specific behavior tested on Windows and POSIX paths; the test suites branch on
  `process.platform` deliberately, gating cases with `it.runIf` / `it.skipIf` rather than an `if`
  (see [Platform-gated tests](TESTING.md#platform-gated-tests)).

## Commit messages

- Inside a multi-commit PR, messages are imperative sentence case with no prefix
  (`Show the shell's directory in the terminal strip`).
- Only the PR title carries the Conventional Commits prefix, and the description after it starts
  lowercase (`feat: show the shell's directory in the terminal strip`).
- A one-commit PR must carry that Conventional Commits title on the commit itself, because the squash
  takes the commit subject. See [RELEASING.md](RELEASING.md#conventions-that-feed-the-bot) for why the
  prefix matters and how the ship PR is merged.
- Never append `Co-Authored-By` or "Generated with …" trailers. Every commit is authored and
  committed under the committing person's own git identity (`git config user.name`/`user.email`),
  never a fixed name or an identity override. Preserve `.claude/settings.json`'s
  `includeCoAuthoredBy: false` and `CLAUDE.md`'s import of `AGENTS.md` when changing harness setup.

## GitHub text

GitHub turns `#` followed by digits into a link to that issue or PR wherever it renders text. That
covers PR titles and descriptions, issue and PR comments, review bodies, inline review comments and
commit messages. It also adds a "mentioned" event to that issue's timeline, and editing the text
afterwards does not remove it. So a review point written as `#3` links to, and leaves a backlink on,
whatever issue or PR 3 happens to be.

- Write `#N` only to reference issue or PR N on purpose (`follow-up to #392`). A closing keyword in
  front of it (`fixes #3`, `closes #3`) also closes that issue once the text lands on `develop`, the
  default branch.
- Refer to numbered points in words: "review item 3", "point 3", "item 3 of the first review". A
  markdown ordered list (`1.`) is fine, because it renders as a list, not a link.
- To show the literal text in a comment, description or review, put it in a code span: `#3` inside
  backticks is not linked. Commit messages are plain text rather than markdown, so leave a hash
  followed by digits out of them entirely unless it is a real reference.
- Before posting, run `grep -n '#[0-9]'` over the body and confirm every hit is an intended reference.
  To see what GitHub actually rendered, read the item's HTML and look for `issue-link` anchors:
  `gh api -H "Accept: application/vnd.github.full+json" <api path> --jq .body_html`.

The **PR metadata** workflow (`scripts/pr-metadata.mjs`) checks develop PRs for these rules and
the Report tight fields: a Conventional Commits title with a lowercase description, no
Co-Authored-By or AI-attribution trailers, and Task / Done / Files / Verification / PR in order. It
lists every `#` + digits it finds as a warning for you to confirm. It is not a required check yet.

## What never gets committed

- Build output (`out/`, `dist/`), `node_modules/`, and `tests/artifacts/`.
- API keys or anything read from the OS keychain — not in settings, logs, transcripts, MCP
  definitions, or the repository.
- Environment files (`.env`, `.env.*`, `.dev.vars`), private keys and certificates (`*.pem`,
  `*.key`, `*.p12`, `*.pfx`). `.gitignore` covers these; use `git add -f` only for a deliberate,
  non-secret test fixture, and say so in the PR.

## Development environment

- `NODE_ENV=production` is set in some environments, which would make a plain `npm install` omit
  every devDependency. The repo's `.npmrc` sets `include=dev`, so a plain `npm install` or `npm ci`
  in the checkout keeps them; electron-builder still packages production modules only. If
  `typecheck`/`test`/`build` report missing modules (`typescript`, `vitest`, `@types/node`,
  `electron-vite`) anyway, run `npm install --include=dev`.
