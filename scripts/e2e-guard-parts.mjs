/**
 * Splits the tests inside one E2E suite across CI machines, for a suite that is too long for one
 * (test-shard.mjs splits by file). VOCS_CODE_TEST_PART=<index>/<total> picks a part; unset runs all.
 *
 * Every machine asks Vitest for the suite's tests and deals the same list out, longest first and
 * each to the part with the least work so far. So every test is in exactly one part, and a new or
 * renamed one lands in a part by itself. The times (e2e-guard-times.json) only balance the parts:
 * a test without one counts as a middling test.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PART_ENV = 'VOCS_CODE_TEST_PART';
const SKIPPED = ['pending', 'skipped', 'todo'];

/** @param {string | undefined} spec */
export function parsePart(spec) {
  if (!spec) return undefined;
  const [index, total] = /^\d+\/\d+$/.test(spec) ? spec.split('/').map(Number) : [0, 0];
  if (index < 1 || index > total) throw new Error(`${PART_ENV} must be <index>/<total> with 1 <= index <= total, got "${spec}"`);
  return { index, total };
}

/** Seconds per test of a suite, from recent CI runs. @param {string} file @returns {Record<string, number>} */
export function testSeconds(file) {
  const times = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'e2e-guard-times.json'), 'utf8'));
  return times[file.replace(/\\/g, '/')] ?? {};
}

/**
 * The names of every test in each part, in suite order, and the seconds each part should take.
 * @param {string[]} names @param {number} total @param {Record<string, number>} seconds
 */
export function splitTests(names, total, seconds = {}) {
  const unique = [...new Set(names)];
  const known = unique.flatMap((name) => seconds[name] ?? []).sort((a, b) => a - b);
  const middling = known[Math.floor(known.length / 2)] ?? 1;
  const weight = (/** @type {string} */ name) => seconds[name] ?? middling;
  const parts = Array.from({ length: total }, () => ({ names: /** @type {string[]} */ ([]), seconds: 0 }));
  for (const name of [...unique].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : 1))) {
    const lightest = parts.reduce((least, part) => (part.seconds < least.seconds ? part : least));
    lightest.names.push(name);
    lightest.seconds += weight(name);
  }
  for (const part of parts) part.names.sort((a, b) => unique.indexOf(a) - unique.indexOf(b));
  return parts;
}

/** What two machines must agree on for their parts to add up to the suite. @param {{ names: string[] }[]} parts */
export function splitId(parts) {
  const names = parts.map((part) => part.names);
  return `${names.flat().length} tests ${createHash('sha256').update(JSON.stringify(names)).digest('hex').slice(0, 16)}`;
}

/**
 * The suite's tests, as `describe > test`. Vitest leaves out a skipped one; partOfReport reports it.
 * @param {string} vitest @param {string} file @param {NodeJS.ProcessEnv} env @param {string} out
 */
export function listTests(vitest, file, env, out) {
  const run = spawnSync(process.execPath, [vitest, 'list', file, `--json=${out}`], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  if (run.status !== 0) throw new Error(`listing the tests of ${file} failed (exit ${run.status ?? 'unknown'})`);
  return JSON.parse(readFileSync(out, 'utf8')).map((/** @type {{ name: string }} */ test) => test.name);
}

/** A `--testNamePattern` for exactly these tests. Vitest matches it against the names joined by spaces. @param {string[]} names */
export function namePattern(names) {
  return `^(?:${names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll(' > ', '(?: >)? ')).join('|')})$`;
}

/**
 * Vitest reports the other parts' tests as skipped. Takes those out, and only those, so that every
 * skip left is a real one; and says what didn't run as the split wanted.
 * @param {string} text @param {{ names: string[] }[]} parts @param {number} index
 */
export function partOfReport(text, parts, index) {
  const mine = new Set(parts[index - 1].names);
  const others = new Set(parts.flatMap((part, at) => (at === index - 1 ? [] : part.names)));
  const report = JSON.parse(text);
  const problems = [];
  const seen = new Set();
  for (const file of report.testResults ?? []) {
    file.assertionResults = (file.assertionResults ?? []).filter((/** @type {{ ancestorTitles?: string[], title: string, status: string }} */ test) => {
      const name = [...(test.ancestorTitles ?? []), test.title].join(' > ');
      seen.add(name);
      if (others.has(name) && SKIPPED.includes(test.status)) return false;
      if (!mine.has(name)) problems.push(`not a test of this part: ${name} (${test.status})`);
      return true;
    });
  }
  for (const name of mine) if (!seen.has(name)) problems.push(`did not run: ${name}`);
  return { text: JSON.stringify(report), problems };
}
