# Conventions

What tooling doesn't decide for you. Formatting basics live in `.editorconfig` and `.gitattributes`; lint, the escape-hatch budget, the import graph and the [unused code check](TESTING.md#unused-code) run under `npm run lint`; tracked-file, dependency and link rules are in `tests/repo-rules.test.ts`; PR titles, descriptions and commit trailers are checked by `scripts/check-pr-text.mjs` in CI.

- **Style:** single quotes and semicolons; trailing commas are optional, so match the surrounding code instead of reformatting it.
- **Files in the user's folders:** in the main process, use `diskFs` (`src/main/util/disk-fs.ts`) for projects and worktrees, and `removeTree` to delete a folder. Electron's own `fs` takes an `.asar` file for a folder and keeps it open once it has looked at it, and `fs.rm` with `maxRetries` tries again at every level, so one stuck file deep down takes hours.
- **Comments:** short and explanatory, in the existing terse style. Say why, not what.
- **Commits inside a multi-commit PR:** imperative sentence case with no prefix (`Show the shell's directory in the terminal strip`). Only the PR title carries the Conventional Commits prefix; a one-commit PR puts that title on the commit, because the squash takes its subject.
- **`#` + digits in GitHub text:** GitHub links it to that issue or PR wherever it renders and leaves a permanent backlink there, so write it only for a deliberate reference (`follow-up to #392`). A closing keyword in front (`fixes #3`) also closes the issue once the text lands on `develop`.
- **Secrets:** API keys and anything read from the OS keychain never go into settings, logs, transcripts, MCP definitions or the repository.
