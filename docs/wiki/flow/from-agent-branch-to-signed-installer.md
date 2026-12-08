---
id: flow/from-agent-branch-to-signed-installer
title: From agent branch to signed installer
kind: flow
status: current
scope: repo
confidence: medium
claim: "A change becomes a release through squash-merge into develop, Conventional Commit titles parsed by release-please on master, and packaged builds that update themselves."
keywords: [release-please, Conventional Commits, squash merge, develop, master, agent branches, auto-update, installers, no AI attribution]
sources:
  - type: file
    ref: README.md
    note: "installers per platform, first-run prompts, self-update behaviour, contributing and PR title rules"
  - type: file
    ref: AGENTS.md
    note: "agent branch naming, develop/master protection, no AI attribution in commits, PR titles feed releases"
anchors:
  - file: AGENTS.md
related:
  - Verification bar and change discipline
  - End-to-end suites ship with the change
created_at: 2026-09-14T11:39:57.836Z
updated_at: 2026-09-14T12:32:41.516Z
updated_by: job:bootstrap
review_state: reviewed
reviewed_by: human
reviewed_at: 2026-09-14T12:32:41.515Z
---
The pipeline is short and every step constrains the previous one, so it is worth knowing before writing a commit message.

**Branches.** The default branch is `develop`; all PRs land there. Agents work on their own branch named `<agent>/<slug>` (for example `pi/<slug>`) and may rebase or force-push that branch freely. Nobody rewrites `develop` or `master` history, and nobody force-pushes a branch they did not create — the permission gate still prompts for force-push below Full access.

**Commits and PRs.** PRs are squash-merged, and titles follow Conventional Commits (`feat:`, `fix:`, `chore:`, `docs:` …). The squash commit's message is what the release bot parses on `master` to write the changelog and pick version bumps — so the PR title is release metadata, not decoration. Commits carry no AI attribution: no `Co-Authored-By` and no "Generated with …" trailers, every commit authored as Vocs Ong only. Claude Code's `includeCoAuthoredBy` is pinned off and the Claude instructions import the shared agreement file; if the harness list changes, both must stay in place.

**Installers.** Packaged builds are published per platform (Windows x64 exe, macOS arm64 and x64 dmgs, Linux AppImage) and require no Node.js; running from source needs Node 22+. They are currently unsigned, so each platform shows one first-run prompt. A packaged build checks GitHub Releases on startup (and from Settings → About), shows a pill in the title bar when an update exists, and offers restart-to-install once the download finishes — but the prompt waits until no session is running a turn, so an update never cuts off work in progress. The update feed itself is produced by the releasing documentation referenced from the README.

