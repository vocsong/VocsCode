#!/usr/bin/env node
/**
 * Repeatable storage and SQLite responsiveness benchmark for Issue #1022.
 *
 * Usage:
 *   node scripts/benchmark-storage.mjs --phase sqlite  [--sessions 80] [--items 40] [--json]
 *   node scripts/benchmark-storage.mjs --phase storage [--records 50000] [--json]
 *
 * Phases:
 *   - `sqlite` (Slice 2): compares main-process event-loop lag during concurrent FTS5 backfill,
 *     interactive search queries, and memory writes (direct main-thread vs. shared worker).
 *   - `storage` (Slice 3): measures:
 *       (a) cold-open paged transcript latency on a multi-MB transcript with vs. without `.idx.json` sidecar,
 *       (b) disk size before vs. after idle compaction + >256 KB blob externalization on streaming upserts,
 *       (c) cold-boot load time & RSS delta for 50,000 analytics-executions records (JSONL vs. worker SQLite).
 *
 * Requires `npm run build` so `out/main/sqlite-worker.js` exists.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';

const execFileAsync = promisify(execFile);
const require_ = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '..');
const BUILT_WORKER = path.join(REPO_ROOT, 'out', 'main', 'sqlite-worker.js');

function parseArgs(argv) {
  let phase = 'sqlite';
  let sessions = 80;
  let itemsPerSession = 40;
  let records = 50_000;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--phase' && argv[i + 1]) {
      phase = argv[++i];
    } else if (arg === '--sessions' && argv[i + 1]) {
      sessions = Math.max(10, Number(argv[++i]) || 80);
    } else if (arg === '--items' && argv[i + 1]) {
      itemsPerSession = Math.max(5, Number(argv[++i]) || 40);
    } else if (arg === '--records' && argv[i + 1]) {
      records = Math.max(1000, Number(argv[++i]) || 50_000);
    } else if (arg === '--json') {
      json = true;
    }
  }
  return { phase, sessions, itemsPerSession, records, json };
}

function roundMs(value) {
  return Math.round(value * 100) / 100;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function buildWorkload(sessionCount, itemsPerSession) {
  const keywords = ['permission', 'worktree', 'transcript', 'checkpoint', 'compaction', 'gateway', 'diagnostics', 'isolation'];
  const sessions = [];
  for (let s = 0; s < sessionCount; s++) {
    const sessionId = `bench-s-${s}`;
    const items = [];
    for (let i = 0; i < itemsPerSession; i++) {
      const kw = keywords[(s + i) % keywords.length];
      // Realistic transcript tool/assistant payload (~2.5 KB per item, mirroring real sessions).
      const pad = `step ${i} in ${sessionId} reviewing ${kw} invariants, WAL concurrency, FTS5 indexing throughput, and session isolation boundaries. `.repeat(20);
      items.push({
        itemId: `item-${i}`,
        kind: i % 3 === 0 ? 'tool' : i % 2 === 0 ? 'assistant' : 'user',
        ts: 1_700_000_000_000 + s * 1000 + i,
        text: `${kw} benchmark payload: ${pad}`
      });
    }
    sessions.push({
      sessionId,
      title: `Session ${s} (${keywords[s % keywords.length]})`,
      goal: `Verify ${keywords[(s + 2) % keywords.length]} handling`,
      context: `/repo/project-${s % 4}`,
      items
    });
  }
  return { sessions, keywords };
}

/**
 * Measures event-loop lag using both Node's native `monitorEventLoopDelay` histogram and a 10ms
 * timer probe so synchronous main-thread stalls show up accurately in p50/p95/max.
 */
function startLagProbe() {
  const hist = monitorEventLoopDelay({ resolution: 1 });
  hist.enable();
  const timerLags = [];
  let expected = performance.now() + 10;
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - expected);
    timerLags.push(lag);
    expected = now + 10;
  }, 10);

  return {
    stop() {
      clearInterval(timer);
      hist.disable();
      const sortedTimer = [...timerLags].sort((a, b) => a - b);
      // Histogram is in nanoseconds; timerLags is in milliseconds.
      const histP50 = hist.percentile(50) / 1e6;
      const histP95 = hist.percentile(95) / 1e6;
      const histMax = hist.max / 1e6;
      return {
        samples: sortedTimer.length,
        p50Ms: roundMs(Math.max(histP50, percentile(sortedTimer, 50))),
        p95Ms: roundMs(Math.max(histP95, percentile(sortedTimer, 95))),
        maxMs: roundMs(Math.max(histMax, sortedTimer.length > 0 ? sortedTimer[sortedTimer.length - 1] : 0))
      };
    }
  };
}

/** Baseline: synchronous DatabaseSync directly on the main thread (pre-Slice-2 architecture). */
async function runDirectBaseline(tempDir, workload) {
  const { DatabaseSync } = require_('node:sqlite');
  const searchDb = new DatabaseSync(path.join(tempDir, 'search.db'));
  const memoryDb = new DatabaseSync(path.join(tempDir, 'memory.db'));

  try {
    searchDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    searchDb.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY, sessionId TEXT NOT NULL, itemId TEXT NOT NULL,
        kind TEXT NOT NULL, ts INTEGER NOT NULL, text TEXT NOT NULL, UNIQUE(sessionId, itemId)
      );
      CREATE INDEX IF NOT EXISTS items_session ON items(sessionId);
      CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(text, content='items', content_rowid='id', tokenize='porter unicode61');
      CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN INSERT INTO fts(rowid, text) VALUES (new.id, new.text); END;
      CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN INSERT INTO fts(fts, rowid, text) VALUES ('delete', old.id, old.text); END;
      CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE ON items BEGIN INSERT INTO fts(fts, rowid, text) VALUES ('delete', old.id, old.text); INSERT INTO fts(rowid, text) VALUES (new.id, new.text); END;
      CREATE TABLE IF NOT EXISTS files (sessionId TEXT PRIMARY KEY, mtime INTEGER NOT NULL, size INTEGER NOT NULL);
    `);
    memoryDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;');
    memoryDb.exec(`
      CREATE TABLE IF NOT EXISTS records (
        rowid INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, projectId TEXT, type TEXT NOT NULL,
        kind TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL, title TEXT NOT NULL,
        text TEXT NOT NULL, origin TEXT NOT NULL, data TEXT NOT NULL, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(title, text, content='records', content_rowid='rowid', tokenize='porter unicode61');
      CREATE TRIGGER IF NOT EXISTS records_ai AFTER INSERT ON records BEGIN INSERT INTO records_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text); END;
    `);

    const delItems = searchDb.prepare('DELETE FROM items WHERE sessionId = ?');
    const upsertItem = searchDb.prepare(
      `INSERT INTO items(sessionId, itemId, kind, ts, text) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(sessionId, itemId) DO UPDATE SET kind = excluded.kind, ts = excluded.ts, text = excluded.text`
    );
    const setCov = searchDb.prepare('INSERT OR REPLACE INTO files(sessionId, mtime, size) VALUES (?, ?, ?)');
    const querySearch = searchDb.prepare(
      `SELECT i.sessionId, i.itemId, snippet(fts, 0, char(1), char(2), char(8230), 18) AS snip
       FROM fts JOIN items i ON i.id = fts.rowid WHERE fts MATCH ? ORDER BY bm25(fts) LIMIT 60`
    );
    const insertMem = memoryDb.prepare(
      `INSERT INTO records(id, projectId, type, kind, scope, state, title, text, origin, data, createdAt, updatedAt)
       VALUES (?, ?, 'episodic', 'lesson', 'project', 'candidate', ?, ?, 'agent:bench', '{"sources":[]}', ?, ?)`
    );

    const searchLatencies = [];
    const memoryLatencies = [];
    const probe = startLagProbe();
    const wallStart = performance.now();

    // Yield once per session (mirroring async readTranscript between synchronous SQLite backfill writes).
    for (let s = 0; s < workload.sessions.length; s++) {
      const session = workload.sessions[s];
      searchDb.exec('BEGIN');
      delItems.run(session.sessionId);
      for (const item of session.items) {
        upsertItem.run(session.sessionId, item.itemId, item.kind, item.ts, item.text);
      }
      setCov.run(session.sessionId, 1_700_000_000_000, session.items.length * 100);
      searchDb.exec('COMMIT');

      if (s % 2 === 0) {
        const kw = workload.keywords[s % workload.keywords.length];
        const t0 = performance.now();
        querySearch.all(`"${kw}"`);
        searchLatencies.push(performance.now() - t0);

        const m0 = performance.now();
        const now = new Date().toISOString();
        insertMem.run(`mem_direct_${s}`, 'proj_bench', `Lesson ${s}`, `Direct main-thread memory record for ${kw} step ${s}`, now, now);
        memoryLatencies.push(performance.now() - m0);
      }

      // Yield via setTimeout(0) so the timer lag probe observes every synchronous backfill stall.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const wallMs = roundMs(performance.now() - wallStart);
    const lag = probe.stop();
    const sortedSearch = [...searchLatencies].sort((a, b) => a - b);
    const sortedMem = [...memoryLatencies].sort((a, b) => a - b);

    return {
      mode: 'direct-main-thread',
      wallMs,
      eventLoopLag: lag,
      interactiveSearchMs: {
        count: sortedSearch.length,
        p50: roundMs(percentile(sortedSearch, 50)),
        p95: roundMs(percentile(sortedSearch, 95))
      },
      memoryWriteMs: {
        count: sortedMem.length,
        p50: roundMs(percentile(sortedMem, 50)),
        p95: roundMs(percentile(sortedMem, 95))
      }
    };
  } finally {
    searchDb.close();
    memoryDb.close();
  }
}

/** Minimal priority-lane client driving the real built `out/main/sqlite-worker.js` bundle. */
function createBenchWorkerClient(workerPath) {
  const worker = new Worker(workerPath);
  const queues = { interactive: [], write: [], background: [] };
  let active = null;
  let ready = false;
  let nextId = 1;
  let readyResolve;
  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    worker.once('error', reject);
  });

  function pump() {
    if (!ready || active) return;
    const task = queues.interactive.shift() ?? queues.write.shift() ?? queues.background.shift();
    if (!task) return;
    active = task;
    worker.postMessage({ id: task.id, op: task.op, priority: task.priority, params: task.params });
  }

  worker.on('message', (msg) => {
    if (msg && msg.type === 'ready') {
      ready = true;
      readyResolve();
      pump();
      return;
    }
    if (msg && typeof msg.id === 'number' && active && active.id === msg.id) {
      const done = active;
      active = null;
      if (msg.ok) done.resolve(msg.result);
      else done.reject(new Error(`${msg.code}: ${msg.message}`));
      pump();
    }
  });

  return {
    ready: readyPromise,
    call(op, params, priority) {
      return new Promise((resolve, reject) => {
        queues[priority].push({ id: nextId++, op, params, priority, resolve, reject });
        pump();
      });
    },
    async close() {
      await this.call('close', {}, 'write');
      await worker.terminate();
    }
  };
}

/** Candidate: shared worker-thread SQLite (`out/main/sqlite-worker.js`) with priority lanes. */
async function runWorkerCandidate(tempDir, workload) {
  const searchPath = path.join(tempDir, 'search.db');
  const memoryPath = path.join(tempDir, 'memory.db');
  const client = createBenchWorkerClient(BUILT_WORKER);
  await client.ready;

  try {
    const initialMeta = workload.sessions.map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      goal: s.goal,
      context: s.context
    }));
    await client.call('search.open', { dbPath: searchPath, initialMeta }, 'write');
    await client.call('memory.open', { dbPath: memoryPath }, 'write');

    const sessionIds = workload.sessions.map((s) => s.sessionId);
    const searchLatencies = [];
    const memoryLatencies = [];
    const probe = startLagProbe();
    const wallStart = performance.now();

    // Enqueue full background backfill while concurrently issuing interactive searches and memory writes.
    const bgTasks = workload.sessions.map((session) =>
      client.call(
        'search.replaceSessionItems',
        {
          dbPath: searchPath,
          sessionId: session.sessionId,
          items: session.items,
          coverage: { mtime: 1_700_000_000_000, size: session.items.length * 100 }
        },
        'background'
      )
    );

    const fgTasks = [];
    for (let s = 0; s < workload.sessions.length; s += 2) {
      const kw = workload.keywords[s % workload.keywords.length];
      fgTasks.push(
        (async () => {
          const t0 = performance.now();
          await client.call(
            'search.query',
            { dbPath: searchPath, match: `"${kw}"`, sessionIds, category: 'all', limit: 60 },
            'interactive'
          );
          searchLatencies.push(performance.now() - t0);
        })()
      );
      fgTasks.push(
        (async () => {
          const m0 = performance.now();
          await client.call(
            'memory.create',
            {
              dbPath: memoryPath,
              projectId: 'proj_bench',
              input: {
                type: 'episodic',
                kind: 'lesson',
                scope: 'project',
                state: 'candidate',
                title: `Lesson ${s}`,
                text: `Worker-thread memory record for ${kw} step ${s}`,
                sources: []
              },
              origin: 'agent:bench',
              nowMs: Date.now()
            },
            'write'
          );
          memoryLatencies.push(performance.now() - m0);
        })()
      );
      // Pace foreground traffic realistically across the backfill window.
      await new Promise((resolve) => setTimeout(resolve, 2));
    }

    await Promise.all([...fgTasks, ...bgTasks]);
    const wallMs = roundMs(performance.now() - wallStart);
    const lag = probe.stop();
    const sortedSearch = [...searchLatencies].sort((a, b) => a - b);
    const sortedMem = [...memoryLatencies].sort((a, b) => a - b);

    return {
      mode: 'worker-thread-sqlite',
      wallMs,
      eventLoopLag: lag,
      interactiveSearchMs: {
        count: sortedSearch.length,
        p50: roundMs(percentile(sortedSearch, 50)),
        p95: roundMs(percentile(sortedSearch, 95))
      },
      memoryWriteMs: {
        count: sortedMem.length,
        p50: roundMs(percentile(sortedMem, 50)),
        p95: roundMs(percentile(sortedMem, 95))
      }
    };
  } finally {
    await client.close();
  }
}

/* ------------------------------------------------------------------ */
/* Phase: storage (Slice 3)                                           */
/* ------------------------------------------------------------------ */

const BLOB_THRESHOLD = 256 * 1024;
const PREVIEW_BYTES = 16 * 1024;

function stampOf(st) {
  return { size: st.size, mtimeMs: Math.trunc(st.mtimeMs), ctimeMs: Math.trunc(st.ctimeMs) };
}

async function scanTranscriptIndex(file) {
  const handle = await fs.open(file, 'r');
  try {
    const st = await handle.stat();
    const buf = Buffer.allocUnsafe(st.size);
    let read = 0;
    while (read < st.size) {
      const { bytesRead } = await handle.read(buf, read, st.size - read, read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    const orderedIds = [];
    const spans = [];
    const slotById = new Map();
    let offset = 0;
    while (offset < read) {
      const nl = buf.indexOf(0x0a, offset);
      const lineEnd = nl === -1 ? read : nl;
      const nextOffset = nl === -1 ? read : nl + 1;
      const lineLen = lineEnd - offset;
      if (lineLen > 0) {
        const text = buf.toString('utf8', offset, lineEnd).trim();
        if (text) {
          const parsed = JSON.parse(text);
          const span = { offset, length: lineLen };
          const slot = slotById.get(parsed.id);
          if (slot !== undefined) spans[slot] = span;
          else {
            slotById.set(parsed.id, orderedIds.length);
            orderedIds.push(parsed.id);
            spans.push(span);
          }
        }
      }
      offset = nextOffset;
    }
    return { version: 1, stamp: stampOf(st), orderedIds, spans, indexedBytes: read };
  } finally {
    await handle.close();
  }
}

async function readPageWithIndex(file, index, limit = 50) {
  const total = index.orderedIds.length;
  const start = Math.max(0, total - limit);
  const selected = index.spans.slice(start, total);
  const handle = await fs.open(file, 'r');
  const items = [];
  try {
    for (const span of selected) {
      const buf = Buffer.allocUnsafe(span.length);
      let read = 0;
      while (read < span.length) {
        const { bytesRead } = await handle.read(buf, read, span.length - read, span.offset + read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      items.push(JSON.parse(buf.toString('utf8', 0, read)));
    }
  } finally {
    await handle.close();
  }
  return { items, start, total };
}

/** (a) Cold-open paged transcript latency on a multi-MB transcript with vs. without `.idx.json` sidecar. */
async function benchTranscriptColdOpen(root) {
  const dir = path.join(root, 'cold-open');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'transcript.jsonl');
  const sidecar = path.join(dir, 'transcript.idx.json');

  // Generate ~8 MB transcript with 1,500 logical items and streaming upserts (~4,500 rows).
  const lines = [];
  const bodyPad = 'Reviewing transcript indexing, WAL concurrency, compaction thresholds, and blob externalization. '.repeat(18);
  for (let i = 0; i < 1500; i++) {
    const id = `item_${i}`;
    if (i % 2 === 0) {
      lines.push(JSON.stringify({ id, kind: 'assistant', ts: 1_700_000_000_000 + i, text: `draft 1 ${bodyPad.slice(0, 600)}`, streaming: true }));
      lines.push(JSON.stringify({ id, kind: 'assistant', ts: 1_700_000_000_000 + i, text: `draft 2 ${bodyPad.slice(0, 1200)}`, streaming: true }));
    }
    lines.push(JSON.stringify({ id, kind: i % 3 === 0 ? 'tool' : 'assistant', ts: 1_700_000_000_000 + i, name: 'Bash', status: 'done', text: `final ${i} ${bodyPad}`, output: i % 3 === 0 ? bodyPad : undefined }));
  }
  await fs.writeFile(file, `${lines.join('\n')}\n`, 'utf8');
  const st = await fs.stat(file);

  // Measure cold-open WITHOUT sidecar (average of 5 runs).
  const withoutSamples = [];
  let builtIndex;
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    builtIndex = await scanTranscriptIndex(file);
    await readPageWithIndex(file, builtIndex, 50);
    withoutSamples.push(performance.now() - t0);
  }
  await fs.writeFile(sidecar, JSON.stringify(builtIndex), 'utf8');

  // Measure cold-open WITH persisted sidecar (stat + parse sidecar + read 50-item page, average of 5 runs).
  const withSamples = [];
  for (let r = 0; r < 5; r++) {
    const t0 = performance.now();
    const curStamp = stampOf(await fs.stat(file));
    const idx = JSON.parse(await fs.readFile(sidecar, 'utf8'));
    if (idx.stamp.size !== curStamp.size || idx.stamp.mtimeMs !== curStamp.mtimeMs || idx.stamp.ctimeMs !== curStamp.ctimeMs) {
      throw new Error('Unexpected stamp mismatch in benchmark');
    }
    await readPageWithIndex(file, idx, 50);
    withSamples.push(performance.now() - t0);
  }

  withoutSamples.sort((a, b) => a - b);
  withSamples.sort((a, b) => a - b);
  const withoutMedianMs = roundMs(percentile(withoutSamples, 50));
  const withMedianMs = roundMs(percentile(withSamples, 50));
  return {
    transcriptBytes: st.size,
    sidecarBytes: (await fs.stat(sidecar)).size,
    logicalItems: builtIndex.orderedIds.length,
    rawRows: lines.length,
    withoutSidecarMedianMs: withoutMedianMs,
    withSidecarMedianMs: withMedianMs,
    speedupX: withMedianMs > 0 ? roundMs(withoutMedianMs / withMedianMs) : 0
  };
}

/** (b) Disk size before vs. after idle compaction + >256 KB blob externalization on synthetic streaming upserts. */
async function benchCompactionAndBlobs(root) {
  const dir = path.join(root, 'compact-blobs');
  const blobsDir = path.join(dir, 'blobs');
  await fs.mkdir(dir, { recursive: true });
  const rawFile = path.join(dir, 'transcript.jsonl');

  const rawRows = [];
  // 20 assistant turns each streamed across 12 checkpoints (~20 KB final each -> ~2.5 MB raw vs ~400 KB live).
  for (let turn = 0; turn < 20; turn++) {
    const id = `a_${turn}`;
    for (let step = 1; step <= 12; step++) {
      rawRows.push(JSON.stringify({
        id,
        kind: 'assistant',
        ts: 1_700_000_000_000 + turn * 1000,
        text: `Turn ${turn} checkpoint ${step}: ${'Detailed reasoning and code output line.\n'.repeat(step * 40)}`
      }));
    }
  }
  // 4 oversized tool outputs (>256 KB each, with 2 identical outputs deduplicated via SHA-256 content addressing)
  // streamed across 3 checkpoints each.
  const hugeA = `HEAD_LOG_A\n${'compiler diagnostic line 0123456789 abcdefghijklmnopqrstuvwxyz\n'.repeat(6_000)}TAIL_EXIT_0`;
  const hugeB = `HEAD_LOG_B\n${'test suite output line 9876543210 zyxwvutsrqponmlkjihgfedcba\n'.repeat(7_500)}TAIL_EXIT_1`;
  const toolPayloads = [hugeA, hugeA, hugeB, hugeA];
  for (let i = 0; i < toolPayloads.length; i++) {
    const id = `tool_${i}`;
    const full = toolPayloads[i];
    // Intermediate streaming rows + final row.
    rawRows.push(JSON.stringify({ id, kind: 'tool', ts: 1_700_000_500_000 + i, name: 'Bash', status: 'running', output: full.slice(0, Math.floor(full.length / 2)) }));
    rawRows.push(JSON.stringify({ id, kind: 'tool', ts: 1_700_000_500_000 + i, name: 'Bash', status: 'done', output: full }));
  }

  await fs.writeFile(rawFile, `${rawRows.join('\n')}\n`, 'utf8');
  const bytesBefore = (await fs.stat(rawFile)).size;

  // Compact + externalize >256 KB blobs.
  const t0 = performance.now();
  const byId = new Map();
  const order = [];
  for (const line of rawRows) {
    const item = JSON.parse(line);
    if (!byId.has(item.id)) order.push(item.id);
    byId.set(item.id, item);
  }
  await fs.mkdir(blobsDir, { recursive: true });
  const compactedLines = [];
  const writtenBlobs = new Set();
  for (const id of order) {
    const item = byId.get(id);
    if (item.kind === 'tool' && typeof item.output === 'string' && Buffer.byteLength(item.output, 'utf8') > BLOB_THRESHOLD) {
      const totalBytes = Buffer.byteLength(item.output, 'utf8');
      const hash = createHash('sha256').update(item.output, 'utf8').digest('hex');
      if (!writtenBlobs.has(hash)) {
        await fs.writeFile(path.join(blobsDir, `${hash}.txt`), item.output, 'utf8');
        writtenBlobs.add(hash);
      }
      const half = Math.floor((PREVIEW_BYTES - 128) / 2);
      const preview = `${item.output.slice(0, half)}\n… [externalized ${totalBytes} bytes] …\n${item.output.slice(-half)}`;
      compactedLines.push(JSON.stringify({ ...item, output: preview, outputBlob: { hash, bytes: totalBytes, previewBytes: Buffer.byteLength(preview, 'utf8') } }));
    } else {
      compactedLines.push(JSON.stringify(item));
    }
  }
  await fs.writeFile(rawFile, `${compactedLines.join('\n')}\n`, 'utf8');
  const compactMs = roundMs(performance.now() - t0);

  const transcriptAfterBytes = (await fs.stat(rawFile)).size;
  let blobsTotalBytes = 0;
  for (const hash of writtenBlobs) {
    blobsTotalBytes += (await fs.stat(path.join(blobsDir, `${hash}.txt`))).size;
  }
  const totalAfterBytes = transcriptAfterBytes + blobsTotalBytes;
  return {
    rawRows: rawRows.length,
    compactedItems: compactedLines.length,
    uniqueBlobs: writtenBlobs.size,
    bytesBefore,
    transcriptAfterBytes,
    blobsTotalBytes,
    totalAfterBytes,
    transcriptReductionPct: roundMs(((bytesBefore - transcriptAfterBytes) / bytesBefore) * 100),
    totalDiskReductionPct: roundMs(((bytesBefore - totalAfterBytes) / bytesBefore) * 100),
    compactMs
  };
}

/** (c) Cold-boot load time & RSS delta for 50,000 analytics-executions records (JSONL vs. worker SQLite). */
async function benchAnalyticsBoot(root, recordCount) {
  const dir = path.join(root, 'analytics-boot');
  await fs.mkdir(dir, { recursive: true });
  const jsonlPath = path.join(dir, 'analytics-executions.jsonl');
  const dbPath = path.join(dir, 'analytics-executions.db');

  // Seed 50,000 realistic execution records to JSONL.
  const baseTs = Date.now() - 5 * 86_400_000;
  const signatures = [
    'bash | ok | npm',
    'bash | search_no_match | rg',
    'bash | command_not_found | foo',
    'read | ok | file',
    'edit | ok | patch'
  ];
  const chunks = [];
  for (let i = 0; i < recordCount; i++) {
    const sig = signatures[i % signatures.length];
    const sid = `sess_${i % 200}`;
    const rec = {
      k: 'x',
      v: 3,
      id: `${sid}:t_${i}`,
      sessionId: sid,
      ts: baseTs + i * 100,
      endTs: baseTs + i * 100 + 80,
      harness: i % 2 === 0 ? 'claude' : 'pi',
      model: 'anthropic/claude-sonnet-4-5',
      role: 'parent',
      projectRoot: '/repo/vocs-code',
      os: `${process.platform}-10.0`,
      arch: process.arch,
      turn: (i % 15) + 1,
      ingest: 'live',
      facts: { tool: 'bash', op: 'shell', status: i % 5 === 2 ? 'error' : 'done', exitCode: i % 5 === 2 ? 127 : 0, durationMs: 80, command: 'npm test' },
      derived: { outcome: i % 5 === 2 ? 'failure' : 'success', category: i % 5 === 2 ? 'command_not_found' : 'ok', source: 'tool', signature: sig, method: 'rule', confidence: 'high', classifier: 1 }
    };
    chunks.push(JSON.stringify(rec));
  }
  await fs.writeFile(jsonlPath, `${chunks.join('\n')}\n`, 'utf8');
  const jsonlBytes = (await fs.stat(jsonlPath)).size;

  // One-time migrate JSONL into SQLite using the real built worker so the SQLite cold-boot child measures steady-state boot.
  const migrator = createBenchWorkerClient(BUILT_WORKER);
  await migrator.ready;
  let migrateMs = 0;
  try {
    const tMig = performance.now();
    await migrator.call(
      'analytics.migrateJsonl',
      {
        dbPath,
        jsonlPath,
        nowMs: Date.now(),
        retention: { maxRecords: recordCount + 1000, maxDays: 90 },
        classifierVersion: 1,
        eagerLimit: 2_000
      },
      'write'
    );
    migrateMs = roundMs(performance.now() - tMig);
  } finally {
    await migrator.close();
  }
  const sqliteBytes = (await fs.stat(dbPath)).size;

  // Measure JSONL cold-boot in a clean child process.
  const jsonlScript = `
    import { promises as fs } from 'node:fs';
    import { performance } from 'node:perf_hooks';
    const rss0 = process.memoryUsage().rss;
    const heap0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const raw = await fs.readFile(${JSON.stringify(jsonlPath)}, 'utf8');
    const records = new Map();
    for (const line of raw.split('\\n')) {
      if (!line) continue;
      const parsed = JSON.parse(line);
      if (parsed.k === 'x') records.set(parsed.id, parsed);
    }
    const list = [...records.values()].sort((a, b) => a.ts - b.ts);
    const loadMs = performance.now() - t0;
    const tq0 = performance.now();
    const matches = [];
    for (let i = list.length - 1; i >= 0 && matches.length < 50; i--) {
      if (list[i].derived.signature === 'bash | command_not_found | foo') matches.push(list[i]);
    }
    const queryMs = performance.now() - tq0;
    const rss1 = process.memoryUsage().rss;
    const heap1 = process.memoryUsage().heapUsed;
    console.log(JSON.stringify({
      count: list.length,
      matches: matches.length,
      loadMs: Math.round(loadMs * 100) / 100,
      queryMs: Math.round(queryMs * 100) / 100,
      rssDeltaMb: Math.round(((rss1 - rss0) / (1024 * 1024)) * 100) / 100,
      heapDeltaMb: Math.round(((heap1 - heap0) / (1024 * 1024)) * 100) / 100
    }));
  `;

  // Measure Worker SQLite cold-boot (lazy metadata boot + indexed signature query) in a clean child process.
  const sqliteScript = `
    import { performance } from 'node:perf_hooks';
    import { Worker } from 'node:worker_threads';
    const rss0 = process.memoryUsage().rss;
    const heap0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const w = new Worker(${JSON.stringify(BUILT_WORKER)});
    await new Promise((resolve, reject) => {
      w.once('error', reject);
      w.on('message', (m) => { if (m && m.type === 'ready') resolve(); });
    });
    let id = 1;
    const call = (op, params, priority) => new Promise((resolve, reject) => {
      const reqId = id++;
      const onMsg = (m) => {
        if (m && m.id === reqId) {
          w.off('message', onMsg);
          if (m.ok) resolve(m.result);
          else reject(new Error(m.message));
        }
      };
      w.on('message', onMsg);
      w.postMessage({ id: reqId, op, priority, params });
    });
    const opened = await call('analytics.open', {
      dbPath: ${JSON.stringify(dbPath)},
      nowMs: Date.now(),
      retention: { maxRecords: ${recordCount + 1000}, maxDays: 90 },
      classifierVersion: 1,
      eagerLimit: 2000
    }, 'write');
    const loadMs = performance.now() - t0;
    const tq0 = performance.now();
    const queried = await call('analytics.query', {
      dbPath: ${JSON.stringify(dbPath)},
      signature: 'bash | command_not_found | foo',
      limit: 50,
      nowMs: Date.now()
    }, 'interactive');
    const queryMs = performance.now() - tq0;
    const rss1 = process.memoryUsage().rss;
    const heap1 = process.memoryUsage().heapUsed;
    await call('close', {}, 'write');
    await w.terminate();
    console.log(JSON.stringify({
      count: opened.executionCount,
      hydratedAtBoot: opened.records !== null,
      matches: queried.records.length,
      loadMs: Math.round(loadMs * 100) / 100,
      queryMs: Math.round(queryMs * 100) / 100,
      rssDeltaMb: Math.round(((rss1 - rss0) / (1024 * 1024)) * 100) / 100,
      heapDeltaMb: Math.round(((heap1 - heap0) / (1024 * 1024)) * 100) / 100
    }));
  `;

  const jsonlProbe = path.join(dir, 'probe-jsonl.mjs');
  const sqliteProbe = path.join(dir, 'probe-sqlite.mjs');
  await fs.writeFile(jsonlProbe, jsonlScript, 'utf8');
  await fs.writeFile(sqliteProbe, sqliteScript, 'utf8');

  const [{ stdout: jsonlOut }, { stdout: sqliteOut }] = await Promise.all([
    execFileAsync(process.execPath, [jsonlProbe]),
    execFileAsync(process.execPath, [sqliteProbe])
  ]);

  return {
    records: recordCount,
    jsonlBytes,
    sqliteBytes,
    migrateMs,
    jsonl: JSON.parse(jsonlOut.trim()),
    sqlite: JSON.parse(sqliteOut.trim())
  };
}

async function runStoragePhase(args) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-bench-storage-'));
  try {
    const coldOpen = await benchTranscriptColdOpen(root);
    const compaction = await benchCompactionAndBlobs(root);
    const analyticsBoot = await benchAnalyticsBoot(root, args.records);
    const summary = {
      phase: 'storage',
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      coldOpen,
      compaction,
      analyticsBoot
    };
    if (args.json) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    const fmtMb = (b) => `${(b / (1024 * 1024)).toFixed(2)} MB`;
    console.log(`Hybrid storage optimization benchmark (Node ${process.version}, ${process.platform} ${process.arch})`);
    console.log('');
    console.log('(a) Cold-open paged transcript latency (50-item tail page)');
    console.log('| Transcript | Raw rows -> Items | Without `.idx` (ms) | With `.idx` (ms) | Speedup |');
    console.log('| --- | --- | ---: | ---: | ---: |');
    console.log(`| ${fmtMb(coldOpen.transcriptBytes)} | ${coldOpen.rawRows} -> ${coldOpen.logicalItems} | ${coldOpen.withoutSidecarMedianMs} | ${coldOpen.withSidecarMedianMs} | ${coldOpen.speedupX}x |`);
    console.log('');
    console.log('(b) Disk footprint before vs. after idle compaction + >256 KB blob externalization');
    console.log('| Raw rows -> Items | Before | After (`transcript.jsonl`) | After (`blobs/`, deduped) | Total after | Transcript reduction | Total disk reduction | Time (ms) |');
    console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
    console.log(`| ${compaction.rawRows} -> ${compaction.compactedItems} (${compaction.uniqueBlobs} unique blobs) | ${fmtMb(compaction.bytesBefore)} | ${fmtMb(compaction.transcriptAfterBytes)} | ${fmtMb(compaction.blobsTotalBytes)} | ${fmtMb(compaction.totalAfterBytes)} | ${compaction.transcriptReductionPct}% | ${compaction.totalDiskReductionPct}% | ${compaction.compactMs} |`);
    console.log('');
    console.log(`(c) Cold-boot load time & RSS delta (${analyticsBoot.records.toLocaleString('en-US')} analytics-executions records; migration: ${analyticsBoot.migrateMs} ms)`);
    console.log('| Backend | On-disk size | Cold boot load (ms) | Indexed query (ms) | RSS delta (MB) | Heap delta (MB) |');
    console.log('| --- | ---: | ---: | ---: | ---: | ---: |');
    console.log(`| JSONL (full parse) | ${fmtMb(analyticsBoot.jsonlBytes)} | ${analyticsBoot.jsonl.loadMs} | ${analyticsBoot.jsonl.queryMs} | ${analyticsBoot.jsonl.rssDeltaMb} | ${analyticsBoot.jsonl.heapDeltaMb} |`);
    console.log(`| Worker SQLite (WAL) | ${fmtMb(analyticsBoot.sqliteBytes)} | ${analyticsBoot.sqlite.loadMs} | ${analyticsBoot.sqlite.queryMs} | ${analyticsBoot.sqlite.rssDeltaMb} | ${analyticsBoot.sqlite.heapDeltaMb} |`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.phase !== 'sqlite' && args.phase !== 'storage') {
    console.error(`Unsupported --phase "${args.phase}". Supported phases: sqlite, storage`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(BUILT_WORKER)) {
    console.error(`Missing built worker at ${BUILT_WORKER}. Run \`npm run build\` first.`);
    process.exitCode = 1;
    return;
  }
  if (args.phase === 'storage') {
    await runStoragePhase(args);
    return;
  }

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-bench-sqlite-'));
  const directDir = path.join(root, 'direct');
  const workerDir = path.join(root, 'worker');
  await fs.mkdir(directDir, { recursive: true });
  await fs.mkdir(workerDir, { recursive: true });

  try {
    const workload = buildWorkload(args.sessions, args.itemsPerSession);
    const direct = await runDirectBaseline(directDir, workload);
    const worker = await runWorkerCandidate(workerDir, workload);
    const summary = {
      phase: 'sqlite',
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
      workload: {
        sessions: args.sessions,
        itemsPerSession: args.itemsPerSession,
        totalItems: args.sessions * args.itemsPerSession,
        interactiveQueries: worker.interactiveSearchMs.count,
        memoryWrites: worker.memoryWriteMs.count
      },
      direct,
      worker
    };

    if (args.json) {
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    console.log(`SQLite event-loop lag benchmark (${args.sessions} sessions x ${args.itemsPerSession} items = ${args.sessions * args.itemsPerSession} FTS rows)`);
    console.log(`Runtime: Node ${process.version} (${process.platform} ${process.arch})`);
    console.log('');
    console.log('| Mode | Event-loop lag p50 (ms) | Event-loop lag p95 (ms) | Event-loop max stall (ms) | Search p95 (ms) | Memory write p95 (ms) | Wall (ms) |');
    console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    for (const row of [direct, worker]) {
      console.log(
        `| ${row.mode} | ${row.eventLoopLag.p50Ms} | ${row.eventLoopLag.p95Ms} | ${row.eventLoopLag.maxMs} | ${row.interactiveSearchMs.p95} | ${row.memoryWriteMs.p95} | ${row.wallMs} |`
      );
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

await main();
