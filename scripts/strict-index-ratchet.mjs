#!/usr/bin/env node
/**
 * `noUncheckedIndexedAccess` ratchet. The flag is too noisy to switch on at once, so this runs
 * `tsc --noUncheckedIndexedAccess` for the node, web and relay projects and compares the errors
 * with scripts/strict-index-baseline.json. Only a new error fails; fixed ones are reported so the
 * baseline can shrink.
 *
 * An error's fingerprint is its file, its TS code and the trimmed text of its source line — not the
 * line number — so unrelated edits above it don't churn the baseline. Editing a line that already
 * has an error gives it a new fingerprint: guard the index access while you are there.
 *
 *   node scripts/strict-index-ratchet.mjs            check (part of `npm run typecheck`)
 *   node scripts/strict-index-ratchet.mjs --update   drop fixed errors from the baseline (never adds)
 *   node scripts/strict-index-ratchet.mjs --accept   record today's errors, new ones included — a
 *                                                    deliberate, reviewable baseline change
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..');
export const BASELINE_FILE = 'scripts/strict-index-baseline.json';
export const PROJECTS = ['tsconfig.node.json', 'tsconfig.web.json', 'relay/tsconfig.json'];

const ERROR_LINE = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;

/** Parses `tsc --pretty false` output into errors with a line-number-free fingerprint. */
export function parseErrors(output, readLines) {
  const errors = [];
  for (const raw of output.split(/\r?\n/)) {
    const m = ERROR_LINE.exec(raw);
    if (!m) continue;
    const file = m[1].replace(/\\/g, '/');
    const line = Number(m[2]);
    const text = (readLines(file)[line - 1] ?? '').trim();
    errors.push({ file, line, code: m[4], message: m[5], fingerprint: `${file}|${m[4]}|${text}` });
  }
  return errors;
}

/** Fingerprint -> occurrence count, so two identical lines in one file are both tracked. */
export function tally(errors) {
  const counts = {};
  for (const e of errors) counts[e.fingerprint] = (counts[e.fingerprint] ?? 0) + 1;
  return counts;
}

/** New occurrences (fail) and fixed occurrences (shrink) between a baseline and today's tally. */
export function diff(baseline, current) {
  const added = [];
  const fixed = [];
  for (const [fp, n] of Object.entries(current)) if (n > (baseline[fp] ?? 0)) added.push({ fingerprint: fp, count: n - (baseline[fp] ?? 0) });
  for (const [fp, n] of Object.entries(baseline)) if (n > (current[fp] ?? 0)) fixed.push({ fingerprint: fp, count: n - (current[fp] ?? 0) });
  return { added, fixed };
}

const sorted = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

function runTsc(root, project) {
  const tsc = createRequire(path.join(root, 'package.json')).resolve('typescript/bin/tsc');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsc, '--noEmit', '-p', project, '--noUncheckedIndexedAccess', '--pretty', 'false'], { cwd: root });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', reject);
    // tsc exits 0 (clean) or 1/2 (errors reported); anything that printed no diagnostics is a crash.
    child.on('close', (code) => (code === 0 || out.split(/\r?\n/).some((l) => ERROR_LINE.test(l)) ? resolve(out) : reject(new Error(`tsc -p ${project} exited ${code}:\n${out}`))));
  });
}

/** Runs every project and returns { project: errors[] }. */
export async function measure(root = REPO_ROOT, projects = PROJECTS) {
  const cache = new Map();
  const readLines = (file) => {
    if (!cache.has(file)) {
      try { cache.set(file, readFileSync(path.resolve(root, file), 'utf8').split(/\r?\n/)); } catch { cache.set(file, []); }
    }
    return cache.get(file);
  };
  const outputs = await Promise.all(projects.map((p) => runTsc(root, p)));
  return Object.fromEntries(projects.map((p, i) => [p, parseErrors(outputs[i], readLines)]));
}

export function readBaseline(root = REPO_ROOT) {
  try { return JSON.parse(readFileSync(path.join(root, BASELINE_FILE), 'utf8')); } catch { return { projects: {} }; }
}

async function main() {
  const root = REPO_ROOT;
  const started = Date.now();
  const update = process.argv.includes('--update');
  const accept = process.argv.includes('--accept');
  const baseline = readBaseline(root);
  const measured = await measure(root);
  let failed = false;
  let fixedTotal = 0;
  const next = { ...baseline, projects: { ...baseline.projects } };
  for (const [project, errors] of Object.entries(measured)) {
    const current = tally(errors);
    const base = baseline.projects[project] ?? {};
    const { added, fixed } = diff(base, current);
    fixedTotal += fixed.reduce((s, f) => s + f.count, 0);
    if (accept) next.projects[project] = sorted(current);
    else if (update) {
      // Shrink only: keep every baseline entry at min(baseline, today).
      const shrunk = {};
      for (const [fp, n] of Object.entries(base)) { const keep = Math.min(n, current[fp] ?? 0); if (keep) shrunk[fp] = keep; }
      next.projects[project] = sorted(shrunk);
    }
    if (added.length && !accept) {
      failed = true;
      const fresh = new Set(added.map((a) => a.fingerprint));
      console.error(`\n${project}: ${added.reduce((s, a) => s + a.count, 0)} new noUncheckedIndexedAccess error(s):`);
      for (const e of errors.filter((x) => fresh.has(x.fingerprint))) console.error(`  ${e.file}:${e.line}  ${e.code}  ${e.message}`);
    }
  }
  if (update || accept) writeFileSync(path.join(root, BASELINE_FILE), `${JSON.stringify(next, null, 2)}\n`);
  const total = Object.values(measured).reduce((s, e) => s + e.length, 0);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (failed) {
    console.error('\nGuard the index access (check the element exists, use `?.`/`??` with a real fallback, or destructure');
    console.error('with a check) rather than adding `!`. An edited line that already had this error counts as new: fix it');
    console.error(`while you are there. To record a deliberate exception, run \`node scripts/strict-index-ratchet.mjs --accept\` and say why in the PR.`);
    process.exitCode = 1;
  }
  const verb = accept ? 'recorded' : update ? 'updated' : 'checked';
  console.log(`strict-index ratchet ${verb}: ${total} known error(s) across ${PROJECTS.length} projects in ${seconds}s.`);
  if (fixedTotal && !update && !accept) console.log(`${fixedTotal} baseline error(s) are fixed; run \`node scripts/strict-index-ratchet.mjs --update\` to shrink ${BASELINE_FILE}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
}
