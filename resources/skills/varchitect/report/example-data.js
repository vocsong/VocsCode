// Example report-data.js for report.html. Shape and rules: ../REPORT.md. Copy the shape, not the facts.
window.REPORT = {
  version: 1,
  repo: "Vocs Code",
  date: "2026-11-29",
  commit: "fc25435",
  scope: {
    method: "hotspots",
    text: "Six months of size × churn across src/, relay/src/, resources/pi/ and resources/mcp/. Issues 743–745 from the earlier review are already tracked and not repeated.",
    hotspots: [
      { path: "src/main/session-manager.ts", lines: 2456, commits: 102 },
      { path: "src/shared/ipc.ts", lines: 1155, commits: 59 },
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
      dependency: ["local-substitutable"],
      files: [
        { path: "src/main/analytics.ts", range: "500-514", lines: 749, commits: 29 },
        { path: "src/renderer/src/components/analytics/model.ts", range: "66-122", lines: 437, commits: 15 },
        { path: "src/shared/usage-rollup.ts", range: "220-246", lines: 372, commits: 11 }
      ],
      problem: "Two ingestion paths update the harness/tool breakdown independently; the delegated path writes the lifetime row but skips the UTC-day row.",
      solution: "Deepen the ingestion seam so ordinary and delegated tool usage update both report projections together.",
      evidence: { lines: 1558, commits: 55, copies: { count: 2, label: "writers" }, blast: 1, tests: "partial" },
      notes: [
        "Offline witness: delegated harness row 37 → absent when switching All time → 30 days, same fixture.",
        "Tests pin ordinary same-date parity and legacy exclusion, not the bounded delegated row."
      ],
      enforces: "A live observation has the same harness attribution in both scopes when both include its date.",
      wins: ["One place to add dimensions", "One parity test, both views", "No adapter changes"],
      risk: "Persisted analytics: preserve counters, legacy attribution and snapshot redaction.",
      hold: false,
      deletion: "Remove the attribution rule and every consumer rebuilds it, so it earns its keep. The two writers are the duplication.",
      before: {
        type: "flow",
        rows: [
          [{ id: "a", label: "Ordinary tool call" }, { id: "b", label: "Delegated tool volume" }],
          [{ id: "c", label: "Lifetime + UTC day" }, { id: "d", label: "Lifetime only", sub: "Day row missing", kind: "leak" }]
        ],
        edges: [{ from: "a", to: "c" }, { from: "b", to: "d", kind: "leak" }]
      },
      after: {
        type: "flow",
        rows: [
          [{ id: "a", label: "Ordinary tool call" }, { id: "b", label: "Delegated tool volume" }],
          [{ id: "r", label: "Live tool rollup", sub: "One owner for both projections", kind: "deep" }],
          [{ id: "l", label: "Lifetime view" }, { id: "u", label: "UTC-day view" }]
        ],
        edges: [{ from: "a", to: "r", kind: "seam" }, { from: "b", to: "r", kind: "seam" }, { from: "r", to: "l" }, { from: "r", to: "u" }]
      }
    },
    {
      id: "publish-commit",
      title: "Bind Mission publication to the checked commit",
      area: "Mission mode",
      strength: "strong",
      dependency: ["local-substitutable", "mock"],
      files: [
        { path: "src/main/mission-mode/service.ts", range: "897-930", lines: 1673, commits: 8 },
        { path: "src/main/mission-mode/git-ops.ts", range: "500-525", lines: 565, commits: 4 }
      ],
      problem: "Checks verify one commit, but publication re-reads HEAD and can push a different one.",
      solution: "Deepen the publication seam so it owns commit continuity instead of each finish path preserving it.",
      evidence: { lines: 2238, commits: 12, copies: { count: 3, label: "finish paths" }, blast: 1, tests: "none" },
      notes: ["Source trace, not a reproduced failure."],
      enforces: "A check-gated PR contains only the commit that passed; a moved candidate needs fresh evidence.",
      wins: ["One owner for candidate identity", "CI watches what was checked"],
      risk: "Changes a Git publication gate. Keep non-force pushes and owner-only merge.",
      hold: true,
      before: {
        type: "flow",
        rows: [
          [{ id: "c", label: "Passing check", sub: "commit A" }, { id: "h", label: "Branch tip", sub: "read again later" }],
          [{ id: "p", label: "Push + CI receipt", sub: "may be commit B", kind: "leak" }]
        ],
        edges: [{ from: "c", to: "p", kind: "seam" }, { from: "h", to: "p", kind: "leak" }]
      },
      after: {
        type: "flow",
        rows: [
          [{ id: "v", label: "Verified candidate" }],
          [{ id: "pub", label: "Commit-bound publication", sub: "owns identity through handoff", kind: "deep" }],
          [{ id: "ok", label: "Publish exact commit" }, { id: "mv", label: "Moved → back to checks" }]
        ],
        edges: [{ from: "v", to: "pub", kind: "seam" }, { from: "pub", to: "ok" }, { from: "pub", to: "mv" }]
      }
    },
    {
      id: "first-message",
      title: "One owner for first-message context",
      area: "Session creation",
      strength: "worth",
      dependency: ["in-process"],
      files: [{ path: "src/main/session-manager.ts", range: "1211-1658", lines: 2456, commits: 102 }],
      problem: "Dispatch callers must know when to consume first-message context, and two creation paths seed the same three flags.",
      solution: "Put seeding, assembly and consumption behind one module; dispatch keeps its own outcomes.",
      evidence: { lines: 2456, commits: 102, copies: { count: 2, label: "seeding paths" }, blast: 2, tests: "partial" },
      enforces: "Dispatch callers can't clear first-message context on their own.",
      wins: ["Higher locality for retry", "Less for callers to learn"],
      decision: "The 2026-11 session-start decision kept seeding in SessionManager; the drift since justifies a second look.",
      before: { type: "mass", modules: [{ label: "prepareContext", iface: 5, impl: 7 }, { label: "clearFlags", iface: 3, impl: 4 }, { label: "seedFlags ×2", iface: 4, impl: 5 }] },
      after: { type: "mass", modules: [{ label: "FirstMessage", iface: 2, impl: 14 }] }
    }
  ],
  recommendation: {
    id: "tool-rollup",
    why: "Smallest first slice with a measured witness and no human hold; it leaves a parity test the other analytics work can reuse."
  }
};
