#!/usr/bin/env node
/**
 * Repeatable storage and SQLite responsiveness benchmark for Issue #1022.
 *
 * Usage:
 *   node scripts/benchmark-storage.mjs --phase sqlite [--sessions 80] [--items 40] [--json]
 *
 * Compares main-process event-loop lag (p50 / p95 / max ms) during concurrent FTS5 backfill,
 * interactive search queries, and memory writes between:
 *   1. Direct main-thread `node:sqlite` (`DatabaseSync`) — pre-Slice-2 baseline
 *   2. Shared worker-thread SQLite (`out/main/sqlite-worker.js`) with priority lanes — Slice 2
 *
 * Requires `npm run build` so `out/main/sqlite-worker.js` exists.
 */
import { existsSync, promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

const require_ = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '..');
const BUILT_WORKER = path.join(REPO_ROOT, 'out', 'main', 'sqlite-worker.js');

function parseArgs(argv) {
  let phase = 'sqlite';
  let sessions = 80;
  let itemsPerSession = 40;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--phase' && argv[i + 1]) {
      phase = argv[++i];
    } else if (arg === '--sessions' && argv[i + 1]) {
      sessions = Math.max(10, Number(argv[++i]) || 80);
    } else if (arg === '--items' && argv[i + 1]) {
      itemsPerSession = Math.max(5, Number(argv[++i]) || 40);
    } else if (arg === '--json') {
      json = true;
    }
  }
  return { phase, sessions, itemsPerSession, json };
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.phase !== 'sqlite') {
    console.error(`Unsupported --phase "${args.phase}". Supported phases: sqlite`);
    process.exitCode = 1;
    return;
  }
  if (!existsSync(BUILT_WORKER)) {
    console.error(`Missing built worker at ${BUILT_WORKER}. Run \`npm run build\` first.`);
    process.exitCode = 1;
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
