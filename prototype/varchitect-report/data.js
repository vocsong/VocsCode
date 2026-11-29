// Sample report data — the only thing the agent would write per run.
window.REPORT = {
  repo: "Vocs Code",
  date: "2026-11-29",
  commit: "fc25435",
  scope: {
    method: "hotspots",
    text: "Six months of size × churn across src/, relay/src/, resources/pi/ and resources/mcp/. Issues 743–745 from the earlier review are already tracked and not repeated.",
    hotspots: [
      { path: "src/main/session-manager.ts", lines: 2456, commits: 102 },
      { path: "src/shared/ipc.ts", lines: 1155, commits: 59 },
      { path: "src/main/mission-mode/service.ts", lines: 1673, commits: 8 },
      { path: "src/main/analytics.ts", lines: 749, commits: 29 },
      { path: "src/renderer/src/components/Composer.tsx", lines: 1102, commits: 31 }
    ]
  },
  candidates: [
    {
      id: "tool-rollup",
      title: "Give live tool attribution one owner",
      area: "Analytics",
      strength: "strong",
      dependency: "Local-substitutable",
      files: [
        { path: "src/main/analytics.ts:500-514", lines: 749, commits: 29 },
        { path: "src/renderer/src/components/analytics/model.ts:66-122", lines: 437, commits: 15 },
        { path: "src/shared/usage-rollup.ts:220-246", lines: 372, commits: 11 }
      ],
      problem: "Two ingestion paths update the harness/tool breakdown independently; the delegated path writes the lifetime row but skips the UTC-day row.",
      solution: "Deepen the ingestion seam so ordinary and delegated tool usage update both report projections together.",
      evidence: { lines: 1558, commits: 55, copies: "2 writers", blast: 1, tests: "partial" },
      notes: [
        "Offline witness: delegated harness row 37 → absent when switching All time → 30 days, same fixture.",
        "GitNexus d=1: rollupDays 1 (buildScope); the index misses two SessionManager calls found in the checkout.",
        "Tests pin ordinary same-date parity and legacy exclusion, not the bounded delegated row."
      ],
      enforces: "A live observation has the same harness attribution in both scopes when both include its date.",
      wins: ["One place to add dimensions", "One parity test, both views", "No adapter changes"],
      risk: "Persisted analytics: preserve counters, legacy attribution and snapshot redaction. Don't migrate history in the first slice.",
      deletion: "Remove the attribution rule and every consumer has to rebuild it — it earns its keep. The two writers are the duplication.",
      before: {
        type: "flow",
        rows: [
          [ { id: "a", label: "Ordinary tool call" }, { id: "b", label: "Delegated tool volume" } ],
          [ { id: "c", label: "Lifetime + UTC day" }, { id: "d", label: "Lifetime only", sub: "Day row missing", kind: "leak" } ]
        ],
        edges: [ { from: "a", to: "c" }, { from: "b", to: "d", kind: "leak" } ]
      },
      after: {
        type: "flow",
        rows: [
          [ { id: "a", label: "Ordinary tool call" }, { id: "b", label: "Delegated tool volume" } ],
          [ { id: "r", label: "Live tool rollup", sub: "One owner for both projections", kind: "deep" } ],
          [ { id: "l", label: "Lifetime view" }, { id: "u", label: "UTC-day view" } ]
        ],
        edges: [ { from: "a", to: "r", kind: "seam" }, { from: "b", to: "r", kind: "seam" }, { from: "r", to: "l" }, { from: "r", to: "u" } ]
      }
    },
    {
      id: "publish-commit",
      title: "Bind Mission publication to the checked commit",
      area: "Mission mode",
      strength: "strong",
      dependency: "Local-substitutable + mock",
      files: [
        { path: "src/main/mission-mode/service.ts:897-930", lines: 1673, commits: 8 },
        { path: "src/main/assignments/checks.ts:120-154", lines: 302, commits: 1 },
        { path: "src/main/mission-mode/git-ops.ts:500-525", lines: 565, commits: 4 }
      ],
      problem: "Checks verify one commit, but publication re-reads HEAD and can push a different one.",
      solution: "Deepen the publication seam so it owns commit continuity instead of each finish path preserving it.",
      evidence: { lines: 2540, commits: 13, copies: "3 finish paths", blast: 1, tests: "none at seam" },
      notes: [
        "Three finish paths launch the same check/publish workflow; two Git write paths target a branch ref.",
        "Source trace, not a reproduced failure.",
        "No test pins commit continuity across the check-to-publish seam."
      ],
      enforces: "A check-gated PR contains only the commit that passed; a moved candidate needs fresh evidence.",
      wins: ["One owner for candidate identity", "CI watches what was checked", "Tests cross the seam"],
      risk: "Changes a Git publication gate — human hold. Keep non-force pushes and owner-only merge.",
      deletion: "Delete the publication module and three finish paths each re-derive the push target.",
      before: {
        type: "flow",
        rows: [
          [ { id: "c", label: "Passing check", sub: "commit A" }, { id: "h", label: "Branch tip", sub: "read again later" } ],
          [ { id: "p", label: "Push + CI receipt", sub: "may be commit B", kind: "leak" } ]
        ],
        edges: [ { from: "c", to: "p", kind: "seam" }, { from: "h", to: "p", kind: "leak" } ]
      },
      after: {
        type: "flow",
        rows: [
          [ { id: "v", label: "Verified candidate" } ],
          [ { id: "pub", label: "Commit-bound publication", sub: "owns identity through handoff", kind: "deep" } ],
          [ { id: "ok", label: "Publish exact commit" }, { id: "mv", label: "Moved → back to checks" } ]
        ],
        edges: [ { from: "v", to: "pub", kind: "seam" }, { from: "pub", to: "ok" }, { from: "pub", to: "mv" } ]
      }
    },
    {
      id: "first-message",
      title: "One owner for first-message context",
      area: "Session creation",
      strength: "worth",
      dependency: "In-process",
      files: [ { path: "src/main/session-manager.ts:1211-1658", lines: 2456, commits: 102 } ],
      problem: "Dispatch callers must know when to consume first-message context, and two creation paths seed the same three flags.",
      solution: "Put seeding, assembly and consumption behind one module; dispatch keeps its own outcomes.",
      evidence: { lines: 2456, commits: 102, copies: "3 flags × 2 paths", blast: 2, tests: "partial" },
      notes: [ "Flag writes at 470–480 and 1411–1430; assembly at 1622–1658.", "fork-context tests pin once-only handoff." ],
      enforces: "Dispatch callers can't clear first-message context on their own.",
      wins: ["Higher locality for retry", "Less for callers to learn"],
      before: {
        type: "mass",
        modules: [
          { label: "prepareContext", iface: 5, impl: 7 },
          { label: "clearFlags", iface: 3, impl: 4 },
          { label: "seedFlags ×2", iface: 4, impl: 5 }
        ]
      },
      after: { type: "mass", modules: [ { label: "FirstMessage", iface: 2, impl: 14 } ] }
    },
    {
      id: "slash-routing",
      title: "One owner for Composer slash-command routing",
      area: "Composer",
      strength: "speculative",
      dependency: "In-process",
      files: [
        { path: "src/renderer/src/components/Composer.tsx", lines: 1102, commits: 31 },
        { path: "src/shared/harness-commands.ts", lines: 214, commits: 6 },
        { path: "src/renderer/src/components/composer/slash-commands.ts", lines: 188, commits: 5 }
      ],
      problem: "The popover, Enter completion and send routing each interpret command ownership.",
      solution: "One resolver answers 'what does /x mean for this harness' for all three.",
      evidence: { lines: 1504, commits: 42, copies: "3 interpreters", blast: 4, tests: "none at seam" },
      notes: [ "No observed bug yet; drift risk only." ],
      enforces: "A command offered in the popover routes the same way when sent.",
      wins: ["Delete 2 interpreters"],
      before: {
        type: "flow",
        rows: [
          [ { id: "p", label: "Popover" }, { id: "e", label: "Enter completion" }, { id: "s", label: "Send routing" } ],
          [ { id: "h", label: "harness-commands" } ]
        ],
        edges: [ { from: "p", to: "h" }, { from: "e", to: "h", kind: "leak" }, { from: "s", to: "h", kind: "leak" } ]
      },
      after: {
        type: "flow",
        rows: [
          [ { id: "p", label: "Popover" }, { id: "e", label: "Enter completion" }, { id: "s", label: "Send routing" } ],
          [ { id: "r", label: "Command resolver", kind: "deep" } ]
        ],
        edges: [ { from: "p", to: "r", kind: "seam" }, { from: "e", to: "r", kind: "seam" }, { from: "s", to: "r", kind: "seam" } ]
      }
    }
  ],
  recommendation: {
    id: "tool-rollup",
    why: "Smallest first slice with a measured witness, no human hold, and it leaves a parity test the other analytics work can reuse."
  }
};
