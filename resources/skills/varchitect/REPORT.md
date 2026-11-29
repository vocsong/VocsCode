# Report format

The report looks the same on every run because you never write HTML. Copy the fixed template and
write only its data:

1. Make a folder in the OS temp dir: `architecture-review-<timestamp>/`.
2. Copy [report/report.html](report/report.html) into it **unchanged**, with a file copy (`cp` /
   `Copy-Item`), not by reading and rewriting it.
3. Write `report-data.js` beside it: `window.REPORT = { … };`, in the shape of
   [report/example-data.js](report/example-data.js). Copy the shape, not the facts.
4. Open `report.html` and give its absolute path.

The template is self-contained (no CDN, works offline) and checks the data. A red **Report data
problems** banner at the top lists every mistake. Fix the data until the banner is gone; never fix
it by editing the template. Nothing lands in the repo.

The page is a ranked table (one row per candidate) followed by a detail block per candidate, with
diagrams on the left and facts on the right, then the hotspots and a legend. Array order is rank.

## Data

| Field | Rules |
| --- | --- |
| `version` | `1` |
| `repo`, `date`, `commit` | Repo name, `YYYY-MM-DD`, short SHA of the snapshot reviewed |
| `scope.method` | `owner` (the owner named an area) or `hotspots` |
| `scope.text` | One or two sentences: where you looked and what you deliberately skipped |
| `scope.hotspots[]` | `{ path, lines, commits }` from the size × churn list; omit for `owner` |
| `recommendation` | `{ id, why }`: `id` names a candidate; `why` is one sentence |

Each `candidates[]` entry:

| Field | Rules |
| --- | --- |
| `id` | kebab-case, unique; it becomes the anchor |
| `title` | Names the deepening: "One owner for channel access policy" |
| `area` | The product area, in the repo glossary's words |
| `strength` | `strong`, `worth` (worth exploring) or `speculative` |
| `dependency` | List from `in-process`, `local-substitutable`, `ports-and-adapters`, `mock` ([DEEPENING.md](DEEPENING.md)) |
| `files[]` | `{ path, range?, lines, commits }`; `range` like `"500-514"`; `lines` and `commits` are the whole file's (commits in 6 months) |
| `problem`, `solution` | One sentence each, in the vocabulary terms |
| `evidence` | `{ copies: { count, label }, blast, tests }`: `copies` like `{ count: 3, label: "finish paths" }`; `blast` is the code-graph `impact` d=1 count; `tests` at the seam is `full`, `partial` or `none`. Lines and commits are not written here: the template totals them from `files[]` |
| `notes[]` | Short evidence lines: witnesses, line refs, what the index missed |
| `enforces` | The invariant that becomes impossible to break |
| `wins[]` | Six words or fewer each ("Delete 6 copies") |
| `risk`, `hold` | `risk` is one sentence; `hold: true` when the overlay holds this area for human review |
| `decision` | Only when the candidate reopens a recorded decision: which, and why the friction justifies it |
| `deletion` | The deletion test result, one or two sentences |
| `before`, `after` | Diagrams (below); both required |

Every field is required except `scope.hotspots`, `files[].range`, `notes`, `risk`, `hold`,
`decision` and `deletion`; the banner names any required field that is missing or mistyped. Omit an
optional field rather than writing a placeholder. Prose stays sparse; the diagrams carry
the weight.

## Diagrams

Two types. Both render as boxes in the template's own style, so pick the one that shows the
friction and the cure. If a diagram needs a paragraph to be understood, redraw the diagram.

**`flow`** for calls, dependencies and leaks. Nodes are laid out in rows, top to bottom; edges run
downwards between rows.

```js
{ type: "flow",
  rows: [[{ id: "a", label: "Ordinary tool call" }, { id: "b", label: "Delegated tool volume" }],
         [{ id: "r", label: "Live tool rollup", sub: "One owner for both projections", kind: "deep" }]],
  edges: [{ from: "a", to: "r", kind: "seam" }, { from: "b", to: "r", kind: "seam" }] }
```

- Node `kind`: `module` (default), `deep` (the deepened module) or `leak` (where knowledge leaks).
- Edge `kind`: `call` (default), `seam` (the seam the change deepens) or `leak`.
- Keep it to 2–4 rows and up to 3 nodes a row; `sub` is a few words.

**`mass`** for shallow vs deep: one bar per module, interface height over implementation height,
on one fixed scale so Before and After compare directly.

```js
{ type: "mass", modules: [{ label: "prepareContext", iface: 5, impl: 7 }] }
```

Shallow modules have `iface` close to `impl`; the deepened module has a small `iface` and a large
`impl`. Use relative units (roughly exported members vs. hundreds of lines); keep totals under ~20.

## Top recommendation

Which candidate first and why: usually the best evidence-to-effort ratio, or the one that makes
the next candidates cheaper. It shows as the strip above the table and marks that row.
