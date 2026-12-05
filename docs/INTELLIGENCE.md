# Local Knowledge and Memory

Open a session, then **Knowledge** in the right panel (Standard or Zen). The **Knowledge** view still browses, reviews, rejects and publishes the project wiki. The other views are local desktop controls:

| View | What you can do |
| --- | --- |
| **Memory** | Read automatically saved notes, record a lesson or preference, reflect on a session, review or forget memory, and export or import project records. |
| **Collections** | See the current project identity and choose which known local projects may share knowledge. Membership starts with promoted records only. Enabling wiki sharing exposes current project wiki claims, not branch pages, source bodies or other sessions' transcripts. |
| **Evidence** | Search this project, or explicitly look across its collections. Compile a bounded packet with citations, history, missing providers, stale evidence and known conflicts. |
| **Usage** | Opt in to tracking for this project, inspect 7 or 30 days of local usage, and rate the latest lookup from the current agent session. |
| **Sources** | Manage the tool gateway, collection search, personal recall, reflection and the built-in Graphify index. |

## What to trust

- **AGENTS.md and explicit user rules come first.** Use GitNexus and the working tree for current code structure. Neither Graphify nor memory replaces source verification.
- **Markdown is still the project wiki.** Existing pages, branch overlays, and rejection tombstones stay under `<project>/.vocs-code/wiki`. Publishing to `docs/wiki/` remains explicit. Upgraded pages can carry source/verification metadata; old pages still load without being rewritten on read.
- **A record of what happened is not a current fact.** Captured episodes and agent-derived candidates remain historical. A resolving commit is a citation, not proof of the claim. Agents may record local observations; they cannot replace the text or claim of a human-reviewed page. A differing proposal is filed for review instead.
- **Verify before sharing.** Agents can request promotion, but the desktop owner reviews the snapshot before it is shared. Collection recipients see the promoted text and source attribution, not private attachments or transcripts. Revocation removes that guidance from retrieval; Forget also deletes the memory record and its index entry and blocks automatic re-capture. The original transcript or a separately published wiki page is a different source and is not deleted by Forget.

## Privacy and storage

Project IDs, collection memberships and pending promotions live in the desktop profile (`userData/intelligence`), alongside the SQLite memory ledger and its derived search index. Project identity is local and stable across a repository's linked worktrees. It is not an account identity; matching a repository name is not permission to share. Project-only retrieval does not fan out. Personal recall is off by default; preferences are declared by the user, never inferred during reflection. The project export is a local JSON file and excludes personal and collection records, the transcript index and graph caches. An import does not carry the authority of the exporting user.

## Measure whether Knowledge helps

Open **Knowledge → Usage** in a normal Vocs Code development session and enable tracking for the
project you want to measure. It's off by default, has no backfill, and doesn't change what agents
receive or make extra model calls. Use Vocs Code as usual, then return to see the report. Rate an
Evidence result (including an empty result) where it appears, or use **Usage** to rate the latest
agent lookup from the selected session. If the report was already open, press **Refresh** first.
A rating can be changed while its receipt is valid; receipts expire after one hour or restart.

| Metric | What it tells you |
| --- | --- |
| Lookups with evidence, no evidence, or failed | Whether each measured request returned any evidence, split between **Desktop Evidence** and **Agent tools**. Empty isn't wrong, and a hit isn't necessarily relevant. A retry is another lookup, not another question. |
| Helped, didn't help, and how many were rated | Direct feedback from you. Compare helped / rated alongside rated / total, not helped / total. Unrated lookups aren't negative votes, and the people or tasks that get rated may not be representative. |
| Wiki, memory, local learning, history, graph, collections | Number of lookups that returned each source. Several sources can appear in one lookup, and the source counts don't assign credit. A compiled packet counts only the evidence that fit, once. |
| Local latency, stale graph, truncated packets, tool response size | Where to investigate friction. Latency uses coarse p50/p95 buckets (p95 needs at least 20 lookups). Agent response size is local tool text in UTF-8 bytes for hits and empty results, not billed input tokens. |

The scope is desktop Evidence search/compile and evidence-returning calls through the authenticated
memory gateway. Standalone MCP, wiki browsing, startup priming, index jobs, writes, and requests
refused or abandoned at the gateway aren't counted. A hit means the app returned evidence; it
can't tell whether a model used it or a user saw it. Numbers are by the
requesting project's root, so its worktrees share them; independent clones don't pool counts.

The app saves daily counters and coarse latency buckets under a hashed root in
`userData/intelligence/knowledge-usage.json`. It doesn't save queries, prompts, results, citations,
paths or session IDs in that file. The report never goes to code.vocs.io. The windows count UTC
calendar days including today. Counts older than 30 days are removed on the next launch or write.
Switching tracking off keeps existing totals; **Clear counts** deletes them for this project
without changing whether tracking is on or touching the wiki, memory, or transcripts.

For a first read, use the 7-day window on Vocs Code and check the counts and rating coverage before
comparing percentages. A lot of lookups with no evidence suggests a coverage problem; a lot of
hits rated unhelpful suggests a relevance problem. To measure **time or tokens saved**, run a
separate comparison with the same model and held-out tasks, independent correctness checks,
and actual usage per correct answer. See the [offline benchmark](KNOWLEDGE-BENCHMARK.md).

## What works in the background

- **Start with wiki context.** A new session gets a bounded project wiki digest when wiki priming is enabled. Memory and history are retrieved when the agent calls the scoped tools or you search **Evidence**; the app does not inject past conversations into every turn.
- **Learn locally.** **Sources → Session reflection** defaults to **Local after completed turns** when no mode was saved. A completed ordinary user turn can leave a short lesson or work outcome, cited to its reply, in **Memory**. The app observes new saved turns; it does not scan or backfill old sessions. It takes at most 12 observations per session and does not copy prompts, tool output or thinking. It skips plans, managed and controller-created sessions, and ambiguous or unfinished turns. Secret-pattern filtering is best-effort, not a guarantee.
- **Recall without review.** With **Local after completed turns** selected, a topical tool query can return up to three matching passive notes from sessions whose history the agent is allowed to read in the same project. They are cited as **History**, not instructions or current fact, and aren't listed by an empty query, injected into prompts, or shared with a collection. Recall reads the local index; a cloud-backed session can receive those excerpts as ordinary tool results. **Forget** blocks recapture without deleting the transcript. Rewriting or deleting a transcript also removes unreviewed notes whose cited replies are gone.
- **Draft when there is independent evidence.** During normal work, a write-capable agent can check a durable lesson against code, docs or tests and file it in **Knowledge** with `knowledge_record` and `draft: true`. The app checks the cited checkout files or commits exist; that is not proof of the claim. A draft can't replace a page or appear in the digest or collection search. **Accept draft** makes it a current page; **Reject** remembers the claim so it isn't filed again. Publishing still takes an explicit action.

Saved modes are respected. **Off** stops new capture, reflection and agent recall of passive notes without deleting their desktop records. **Manual (Reflect button only)** uses the **Reflect** button. **Model-assisted on archive or merge** preserves the opt-in session-end behavior. Both model-assisted paths can send a bounded, redacted transcript excerpt only to the explicitly selected, usable utility model. The wiki's documentation and git-boundary jobs have separate settings; they also require an explicitly selected utility model to run automatically.

## Tools and rollback

Supported harnesses get the `vocs-memory` built-in. With the gateway enabled, the stdio process forwards calls to the desktop through a short-lived loopback capability bound to its session and checkout. It can recall project history even before a wiki exists. The six original tools remain available, along with `intelligence_search`, `intelligence_trace`, `knowledge_record`, `knowledge_promote`, `memory_recall`, `memory_forget` and `context_compile`. Plan-mode sessions can read but not record or request promotion. An agent can forget only memory records it recorded itself in this project; the native desktop owns every other forget, plus approval, membership and configuration actions. Paired web clients have no intelligence-management channels.

Stopping a runtime revokes its capability; expiry requires a fresh runtime. A refused or unavailable gateway never downgrades a live client to a disk reader. Explicitly disable the gateway in **Sources**, then restart the session, to use the standalone six-tool implementation for a project that has a wiki. This rollback does not remove or modify the new ledger. Built-in switches in the MCP panel still control injection.

## Built-in Graphify

Desktop installers include a private, pinned Graphify (`graphifyy==0.9.115`) and Python runtime. Users do not install Python, install a separate MCP server, or download the worker at first use. Vocs Code uses only local AST extraction. Both **Evidence** and the built-in `vocs-memory` tools (`intelligence_search`, `intelligence_trace`, `context_compile`) read the same app-owned cache; neither launches Python on a query.

Graphify defaults on. Opening a supported local Git checkout in an ordinary desktop session queues a background index. Switching sessions in the same checkout reuses the queued or running job. Vocs Code checks that open checkout for new commits; it does not crawl all registered projects. The input is bounded, committed source code, not untracked files, unsaved edits, transcripts, `.vocs-code`, submodules or linked files. No provider keys, model calls, Git hooks or repository writes are needed. Graph citations refer to the indexed commit, not to dirty changes on disk, and remain derived evidence, not reviewed guidance.

Under **Sources**, disable Graphify globally or for one project; existing saved global off choices remain off. Disabling it stops automatic indexing and graph retrieval. **Refresh index** retries a build, and **Clear cache** only removes the derived cache (a later refresh can rebuild it). A missing worker or stale revision is visible without disabling Wiki, Memory or History.

## Not built, and why

- **A second wiki from OpenBrain.** OpenBrain content would be imported as sources. It never becomes a second authoritative wiki or a competing automatic writer inside a project, so one store stays authoritative.
- **Knowledge sync across devices or accounts.** Any future sync first needs stable project IDs, encryption before data leaves the machine, tombstones so deletions propagate, and the relay kept separate: it carries remote sessions and must not become a knowledge database.
