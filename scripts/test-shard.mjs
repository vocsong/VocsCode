#!/usr/bin/env node
/**
 * Splits a test file list across CI shards so the serial suites finish in a fraction of the wall
 * time while every machine still runs its files one at a time. VOCS_CODE_TEST_SHARD=<index>/<total>
 * (1-based, as in `vitest --shard`) picks a shard; unset runs everything, as locally.
 *
 * The split is explicit, not Vitest's own `--shard`, because the no-skip checks have to know which
 * named files a shard owns (`vitest list` ignores `--shard`). Files are sorted and dealt round-robin,
 * so every file lands in exactly one shard on every platform, with no timing table to maintain.
 *
 * CLI: `node scripts/test-shard.mjs offline <index>/<total>` prints that shard's offline Vitest
 * files, one per line. It takes the shard as an argument so `npm test` never inherits the variable.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveVitestBin } from './vitest-bin.mjs';

export const SHARD_ENV = 'VOCS_CODE_TEST_SHARD';
const LIVE = 'tests/smoke.remote-live.test.ts';

/**
 * @param {string | undefined} spec `<index>/<total>`, e.g. `2/3`
 * @returns {{ index: number, total: number } | undefined}
 */
export function parseShard(spec) {
  if (!spec) return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(spec.trim());
  const index = match ? Number(match[1]) : NaN;
  const total = match ? Number(match[2]) : NaN;
  if (!(index >= 1 && total >= 1 && index <= total)) throw new Error(`${SHARD_ENV} must be <index>/<total> with 1 <= index <= total, got "${spec}"`);
  return { index, total };
}

/**
 * This shard's files: the sorted, de-duplicated list dealt round-robin. No shard returns everything.
 *
 * Vitest selects files by case-insensitive substring, so naming `tests/a.test.ts` also runs
 * `tests/A.test.tsx`. Files where one path contains another are dealt as one group, so each still
 * runs in exactly one shard. Grouping can leave a shard empty; callers must not run it unfiltered.
 * @param {string[]} files
 * @param {{ index: number, total: number } | undefined} shard
 */
export function shardFiles(files, shard) {
  const sorted = [...new Set(files.map((file) => file.replace(/\\/g, '/')))].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (!shard) return sorted;
  const folded = sorted.map((file) => file.toLowerCase());
  const parent = sorted.map((_, i) => i);
  /** @param {number} i @returns {number} */
  const root = (i) => (parent[i] === i ? i : (parent[i] = root(parent[i])));
  folded.forEach((file, i) => folded.forEach((other, j) => {
    if (i !== j && other.includes(file)) parent[root(j)] = root(i);
  }));
  const groups = [...new Set(sorted.map((_, i) => root(i)))].sort((a, b) => a - b);
  const mine = new Set(groups.filter((_, k) => k % shard.total === shard.index - 1));
  return sorted.filter((_, i) => mine.has(root(i)));
}

/**
 * Every offline Vitest file (`npm test`'s selection), repo-relative with forward slashes.
 * @param {string} root
 */
export function offlineFiles(root) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vocs-shard-list-'));
  try {
    const list = path.join(dir, 'list.json');
    const env = { ...process.env };
    delete env[SHARD_ENV];
    const run = spawnSync(process.execPath, [resolveVitestBin(import.meta.url), 'list', '--filesOnly', '--exclude', LIVE, `--json=${list}`], { cwd: root, env, stdio: ['ignore', 'ignore', 'inherit'] });
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error(`listing the offline test files failed (exit ${run.status})`);
    return JSON.parse(readFileSync(list, 'utf8')).map((entry) => path.relative(root, entry.file).replace(/\\/g, '/'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, spec] = process.argv.slice(2);
  if (command !== 'offline' || !spec) {
    console.error('usage: node scripts/test-shard.mjs offline <index>/<total>');
    process.exit(2);
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const files = shardFiles(offlineFiles(root), parseShard(spec));
  if (!files.length) {
    console.error('test-shard: this shard has no offline test files');
    process.exit(1);
  }
  process.stdout.write(`${files.join('\n')}\n`);
}
