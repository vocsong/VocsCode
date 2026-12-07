/**
 * Deterministic execution and turn records for the analytics report pins
 * (tests/analytics-report-pin.test.ts). Records are classified by the real classifier from varied
 * tool calls, so the reports see every grouping the dashboard shows: several harnesses, models
 * (including a `|` in one id and calls with no model), versions, shells, exit codes, declined and
 * delegated calls, retries that form incidents, and turns that span the range edges.
 *
 * Changing anything here changes the pinned output, so treat it as frozen.
 */
import { classifyExecution } from '../../src/shared/analytics/classify';
import { codeOutputReport } from '../../src/shared/analytics/code-output';
import { EXECUTION_RETENTION, type ExecutionRecord, type TurnRecord } from '../../src/shared/analytics/records';
import { reliabilityReport } from '../../src/shared/analytics/reliability';

export const PIN_NOW = Date.parse('2026-11-20T12:34:56Z');
const DAY = 86_400_000;

/** mulberry32: small, fast and the same on every platform. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HARNESSES = ['pi', 'codex', 'claude', 'cursor', 'antigravity'] as const;
const MODELS: (string | undefined)[] = ['anthropic/claude-opus-5-5', 'openai/gpt-6.2', 'p/m', '/bare-model', 'odd/model|with-bar', undefined];
const VERSIONS: (string | undefined)[] = ['0.85.1', '0.86.0', undefined];
const PROJECTS = ['G:/repo-a', 'G:/repo-b', '/home/u/repo-c'];
const OSES = ['win32-10.0.26200', 'linux-6.8', 'darwin-24.1'];

interface Call {
  tool: string;
  hint?: 'read' | 'edit' | 'execute' | 'search' | 'fetch' | 'think' | 'mcp' | 'agent' | 'other';
  input: unknown;
  ok?: string;
  fail?: string;
  exit?: number;
}

const CALLS: Call[] = [
  { tool: 'bash', hint: 'execute', input: { command: 'rg needle src' }, fail: 'rg: wrong/path: No such file or directory (os error 2)\n\nCommand exited with code 2', exit: 2 },
  { tool: 'bash', hint: 'execute', input: { command: 'ls missing/dir' }, fail: "ls: cannot access 'missing/dir': No such file or directory\n\nCommand exited with code 2", exit: 2 },
  { tool: 'bash', hint: 'execute', input: { command: 'foo --x' }, fail: '/usr/bin/bash: line 1: foo: command not found\n\nCommand exited with code 127', exit: 127 },
  { tool: 'bash', hint: 'execute', input: { command: 'git status && npm test' }, fail: 'npm ERR! Test failed.\n\nCommand exited with code 1', exit: 1 },
  { tool: 'bash', hint: 'execute', input: { command: 'grep -r TODO . | head -5' }, fail: 'Command exited with code 1', exit: 1 },
  { tool: 'shell', hint: 'execute', input: { command: ['powershell', '-Command', 'Get-ChildItem nope'] }, fail: "Get-ChildItem : Cannot find path 'nope' because it does not exist.", exit: 1 },
  { tool: 'shell', hint: 'execute', input: { command: 'cat README.md; echo done' } },
  { tool: 'bash', hint: 'execute', input: { command: 'npx vitest run tests/a.test.ts\nnpm run build' }, fail: 'FAIL tests/a.test.ts\n\nCommand exited with code 1', exit: 1 },
  { tool: 'read', hint: 'read', input: { path: 'src/a.ts' }, fail: 'ENOENT: no such file or directory, open src/a.ts' },
  { tool: 'edit', hint: 'edit', input: { path: 'src/b.ts', old_string: 'a', new_string: 'b' }, fail: 'old_string not found in file' },
  { tool: 'write', hint: 'edit', input: { path: 'src/c.ts', content: 'x' } },
  { tool: 'mcp__gitnexus__query', hint: 'mcp', input: { q: 'x' }, fail: 'MCP error -32001: Request timed out' },
  { tool: 'web_fetch', hint: 'fetch', input: { url: 'https://example.com' }, fail: 'fetch failed: 503 Service Unavailable' },
  { tool: 'Task', hint: 'agent', input: { prompt: 'sub' } },
  { tool: 'todo_write', hint: 'think', input: { todos: [] } }
];

export interface PinData {
  records: ExecutionRecord[];
  turns: TurnRecord[];
}

export function pinData(seed = 20261120, count = 900): PinData {
  const rand = prng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  const records: ExecutionRecord[] = [];
  const turns: TurnRecord[] = [];
  const sessions = Array.from({ length: 24 }, (_, i) => ({
    id: `s${i}`,
    harness: HARNESSES[i % HARNESSES.length]!,
    model: MODELS[i % MODELS.length],
    version: VERSIONS[i % VERSIONS.length],
    project: PROJECTS[i % PROJECTS.length]!,
    os: OSES[i % OSES.length]!,
    turn: 0
  }));
  // Spread over 120 days so the 7/30/90/all ranges each cut through the data.
  let ts = PIN_NOW - 120 * DAY;
  const step = (120 * DAY) / count;
  for (let i = 0; i < count; i++) {
    const s = pick(sessions);
    ts += Math.floor(step * (0.25 + rand() * 1.5));
    if (ts > PIN_NOW - 1000) ts = PIN_NOW - 1000 - (count - i) * 37;
    if (rand() < 0.18 || s.turn === 0) {
      s.turn += 1;
      const r = rand();
      const status: TurnRecord['status'] = r < 0.7 ? 'completed' : r < 0.82 ? 'failed' : r < 0.94 ? 'interrupted' : 'open';
      const startTs = ts - 500;
      const usage = rand() < 0.8 ? { inputTokens: Math.floor(rand() * 5000), outputTokens: Math.floor(rand() * 3000), cacheReadTokens: Math.floor(rand() * 20000), cacheWriteTokens: Math.floor(rand() * 900), costUsd: Math.round(rand() * 1e4) / 1e5 } : undefined;
      turns.push({ v: 2, id: `${s.id}:turn:${s.turn}`, sessionId: s.id, turn: s.turn, harness: s.harness, ...(s.model ? { model: s.model } : {}), projectRoot: s.project, startTs, ...(status === 'open' ? {} : { endTs: startTs + Math.floor(rand() * 600_000) }), status, ingest: rand() < 0.2 ? 'backfill' : 'live', ...(usage ? { usage } : {}) });
    }
    const call = pick(CALLS);
    const roll = rand();
    // Most calls succeed; failures cluster so retries of one operation form incidents.
    const status: 'done' | 'error' | 'declined' = roll < 0.05 ? 'declined' : call.fail && roll < 0.42 ? 'error' : 'done';
    const output = status === 'error' ? call.fail : call.ok ?? 'ok';
    const exitCode = status === 'error' ? call.exit : call.hint === 'execute' ? (rand() < 0.5 ? 0 : undefined) : undefined;
    const harness = s.harness;
    const tool = harness === 'codex' && call.tool === 'bash' ? 'shell' : call.tool;
    const { facts, derived } = classifyExecution({ harness, tool, hint: call.hint, status, output, exitCode, input: call.input, durationMs: Math.floor(rand() * 4000), platform: s.os.startsWith('win32') ? 'win32' : s.os.startsWith('darwin') ? 'darwin' : 'linux' });
    const delegated = call.hint === 'agent' && rand() < 0.5;
    const subagent = rand() < 0.1;
    records.push({
      v: 2,
      id: `${s.id}:t${i}`,
      sessionId: s.id,
      ts,
      endTs: ts + Math.floor(rand() * 4000),
      harness,
      ...(s.version ? { harnessVersion: s.version } : {}),
      ...(s.model ? { model: s.model } : {}),
      ...(subagent ? { parentModel: 'anthropic/claude-opus-5-5' } : {}),
      role: subagent ? 'subagent' : 'parent',
      projectRoot: s.project,
      os: s.os,
      turn: s.turn,
      ingest: rand() < 0.25 ? 'backfill' : 'live',
      facts,
      derived,
      ...(call.hint === 'edit' && status === 'done' ? (rand() < 0.8 ? { addedLines: Math.floor(rand() * 120) } : {}) : call.hint === 'execute' && rand() < 0.3 ? { addedLines: 0 } : {}),
      ...(delegated ? { weight: 1 + Math.floor(rand() * 30) } : {})
    });
  }
  return { records, turns };
}

/**
 * JSON that keeps what plain JSON would blur: `undefined` members, non-finite numbers and the
 * difference between an absent and an undefined key all show up in a comparison.
 */
export function canonical(value: unknown): unknown {
  if (value === undefined) return { $undefined: true };
  if (typeof value === 'number' && !Number.isFinite(value)) return { $number: String(value) };
  if (Array.isArray(value)) return value.map(canonical);
  if (value instanceof Set || value instanceof Map) throw new Error('reports must not carry Sets or Maps');
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

export const PIN_RANGES = [7, 30, 90, 0] as const;

/** Every report the dashboard and the code.vocs.io snapshot build from the execution log, as built. */
export function pinReportsRaw(data: PinData = pinData()): Record<string, unknown> {
  const retainedFirstTs = Math.min(...data.records.map((r) => r.ts));
  const out: Record<string, unknown> = {};
  for (const rangeDays of PIN_RANGES) {
    const opts = { now: PIN_NOW, rangeDays, retention: EXECUTION_RETENTION, retainedFirstTs };
    out[`reliability:${rangeDays}`] = reliabilityReport(data.records, data.turns, opts);
    out[`codeOutput:${rangeDays}`] = codeOutputReport(data.records, data.turns, opts);
  }
  // A full log hits the retention cap, which is what turns the truncation note on.
  const capped = { now: PIN_NOW, rangeDays: 30, retention: { maxRecords: data.records.length, maxDays: 90 }, retainedFirstTs };
  out['reliability:30:capped'] = reliabilityReport(data.records, data.turns, capped);
  out['codeOutput:30:capped'] = codeOutputReport(data.records, data.turns, capped);
  out['reliability:empty'] = reliabilityReport([], [], { now: PIN_NOW, rangeDays: 30, retention: EXECUTION_RETENTION });
  return out;
}

/** The same reports in canonical form (see `canonical`). */
export function pinReports(data: PinData = pinData()): unknown {
  return canonical(pinReportsRaw(data));
}

export interface PinEntry {
  /** SHA-256 of the report's canonical JSON: every member, order and value. */
  sha256: string;
  /** SHA-256 of `JSON.stringify(report)` as built: the bytes the relay snapshot uploads, key order included. */
  rawSha256: string;
  /** Readable headline numbers, so a failing pin says roughly what moved. */
  headline: unknown;
}

/** The committed form of the pin: a digest per report plus its headline counts. */
export function pinDigest(reports: unknown, sha256: (text: string) => string, raw: Record<string, unknown>): Record<string, PinEntry> {
  const out: Record<string, PinEntry> = {};
  for (const [key, report] of Object.entries(reports as Record<string, Record<string, unknown>>)) {
    out[key] = { sha256: sha256(JSON.stringify(report)), rawSha256: sha256(JSON.stringify(raw[key])), headline: { coverage: report.coverage, overall: (report.overall as Record<string, unknown> | undefined)?.counts ?? null } };
  }
  return out;
}
