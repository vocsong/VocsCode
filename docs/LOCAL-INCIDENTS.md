# Reading desktop incident history

In the affected profile's Electron user-data directory, open `logs/incidents.jsonl` alongside `main.log`. Use the directory printed as `user data:` at startup (development and installed profiles differ). Read `.7` through `.1`, then the current file, oldest first. For example, from that logs directory in PowerShell:

```powershell
$files = @(7..1 | ForEach-Object { "incidents.jsonl.$_" }) + 'incidents.jsonl'
$files | Where-Object { Test-Path $_ } | ForEach-Object { Get-Content $_ } | ForEach-Object { $_ | ConvertFrom-Json } | ConvertTo-Json -Depth 6
```

One line per nonempty minute, plus a best-effort shutdown drain. `version` identifies the build; `run` is the writer start time. All timestamps are Unix milliseconds (UTC); convert with `[DateTimeOffset]::FromUnixTimeMilliseconds($value)`. Compare records from the same run and time range. Each counter has `first`, `last`, `count` and `maxMs`. Add counts, not lines. A slow disk can stretch a window. `lostWindows` marks failed persistence, not a complete loss count. Crashes, shutdown timeouts and pending renderer batches can leave gaps.

- `stall`: main watchdog delay beyond its 250 ms interval, at least 1000 ms. `worst` keeps the largest delay in the window. Inspect `[end - lagMs - 250, end]`. `sync` is the longest registered IPC invocation before returning a value or promise; `elapsed` includes awaiting work. Both require at least 50 ms and completion between ticks. Compare `start` and `ms` with that interval. A large synchronous overlap is a candidate blocker; elapsed alone can be a victim. No span means no qualifying completion, not an idle thread. `processCpuMs` covers all process threads between ticks, so can exceed wall time. Low CPU suggests waiting or suspension; check clock changes and sleep before diagnosing a freeze.
- `resize`: known ResizeObserver loop errors, batched in the renderer for five seconds before the general error cap. Times mark receipt, `maxMs` the longest first-to-last event span in a batch. Background throttling can delay receipt. `observers` counts errors preceded within 50 ms by each app callback site (for example `transcriptRows` versus `transcriptViewport`). Search for `resizeObserver('transcriptRows'` in the corresponding build's source to locate the callback. Several sites can match one error, so don’t add them together. `unknown` means no recent instrumented callback, including possible third-party observers. Repeated matches are leads, not proof of cause. Only fixed site labels and counts are retained, never DOM elements, text, selectors or stacks.
- `imageMissing`: external image reads rejected with ENOENT, not denied files or unsupported types. `maxMs` is request duration.
- `syncClear`, `syncManifest`, `syncSnapshot`, `syncPart`, `syncCommit`: analytics failures by phase; duration covers the attempt including retries. Skips are not failures. These counters never join the uploaded snapshot.

Eight files of 2 MiB each, independent of main-log churn. At one 1 KiB line per minute that is about eleven days; restarts and record sizes affect coverage. No request bodies, paths, error strings, stacks or stable user identifiers are collected here. No upload. Share only the relevant rows, not the entire logs folder. Delete the incident files with the app closed to clear history.
