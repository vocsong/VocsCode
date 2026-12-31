#!/usr/bin/env node
/**
 * Unused code ratchet: exports, types, files and dependencies nothing uses, found by knip with the
 * settings in knip.jsonc and compared with scripts/unused-code.json. Only a new finding fails; fixed
 * ones are reported so the list can shrink.
 *
 * The list holds names without their files (a file goes by its last path part), so moving code does
 * not change it. A name that is unused in two places is listed twice. The price: when one unused `foo`
 * goes and another arrives in the same change, the check does not see it.
 *
 *   node scripts/unused-code.mjs            check, exit 1 on a new finding (part of `npm run lint`)
 *   node scripts/unused-code.mjs --update   drop fixed findings from the list (never adds)
 *   node scripts/unused-code.mjs --init     record today's findings as a fresh starting point
 *
 * To accept one new finding, add its name to the JSON by hand, where a reviewer sees it.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..');
export const BASELINE_FILE = 'scripts/unused-code.json';

/** knip's names for the kinds it reports, in plain words. A kind missing here goes by knip's name. */
const LABELS = {
  files: 'Unused files',
  exports: 'Unused exports',
  types: 'Unused exported types',
  dependencies: 'Unused dependencies',
  devDependencies: 'Unused devDependencies',
  duplicates: 'Exports with two names',
  enumMembers: 'Unused enum members',
  namespaceMembers: 'Unused namespace members',
};

const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Flattens knip's JSON report into `{ kind, name, file, line }`. */
export function parseReport(report) {
  const findings = [];
  for (const { file, ...kinds } of report.issues) {
    for (const [kind, items] of Object.entries(kinds)) {
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        const parts = Array.isArray(item) ? item : [item];
        const names = parts.map((p) => (p.namespace ? `${p.namespace}.${p.name}` : p.name));
        const name = kind === 'files' ? path.posix.basename(file) : names.sort(compareStrings).join(' = ');
        findings.push({ kind, name, file, line: parts[0]?.line });
      }
    }
  }
  return findings;
}

/** The list as it is stored: kind -> sorted names, a repeated name once per finding. */
export function toBaseline(findings) {
  const out = {};
  for (const { kind, name } of findings) (out[kind] ??= []).push(name);
  return Object.fromEntries(Object.keys(out).sort(compareStrings).map((kind) => [kind, out[kind].sort(compareStrings)]));
}

const tally = (names) => {
  const counts = new Map();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return counts;
};

/** What today's findings add to the list (fail) and what the list still holds that is fixed (shrink). */
export function compare(baseline, findings) {
  const current = toBaseline(findings);
  const added = [];
  const fixed = [];
  for (const kind of [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort(compareStrings)) {
    const before = tally(baseline[kind] ?? []);
    const now = tally(current[kind] ?? []);
    for (const [name, n] of now) if (n > (before.get(name) ?? 0)) added.push({ kind, name, count: n - (before.get(name) ?? 0) });
    for (const [name, n] of before) if (n > (now.get(name) ?? 0)) fixed.push({ kind, name, count: n - (now.get(name) ?? 0) });
  }
  return { added, fixed };
}

/** The list without its fixed entries; it never gains one. */
export function shrink(baseline, fixed) {
  const drop = new Map(fixed.map((f) => [`${f.kind} ${f.name}`, f.count]));
  const kept = Object.entries(baseline).map(([kind, names]) => [kind, names.filter((name) => {
    const left = drop.get(`${kind} ${name}`) ?? 0;
    if (left) drop.set(`${kind} ${name}`, left - 1);
    return !left;
  })]);
  return Object.fromEntries(kept.filter(([, names]) => names.length));
}

/** Failure text: every place that has the name, since a name alone can't tell which one is new. */
export function report(added, findings) {
  const lines = [];
  for (const kind of new Set(added.map((a) => a.kind))) {
    lines.push(`New: ${LABELS[kind] ?? kind}`);
    for (const { name, count } of added.filter((a) => a.kind === kind)) {
      const places = findings.filter((f) => f.kind === kind && f.name === name);
      for (const { file, line } of places) lines.push(`  ${file}${line ? `:${line}` : ''}  ${name}`);
      if (places.length > count) lines.push(`    (${count} more than ${BASELINE_FILE} allows)`);
    }
  }
  lines.push(
    'Remove it, or drop the `export` if only its own file needs it.',
    'If something loads the file by path or by name while it runs, add the file to `entry` in knip.jsonc.',
    `If it has to stay unused for now, add its name to ${BASELINE_FILE} by hand and say why in the PR.`,
  );
  return lines.join('\n');
}

/** Runs knip on the tree at `root` with that tree's settings. */
export function measure(root = REPO_ROOT) {
  // knip exports only dist/index.js, so its command is found from there.
  const bin = path.resolve(createRequire(import.meta.url).resolve('knip'), '../../bin/knip.js');
  const run = spawnSync(process.execPath, [bin, '--reporter', 'json', '--no-exit-code', '--no-progress'], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`knip failed (exit ${run.status}):\n${run.stdout}${run.stderr}`);
  return parseReport(JSON.parse(run.stdout));
}

export function readBaseline(root = REPO_ROOT) {
  return JSON.parse(readFileSync(path.join(root, BASELINE_FILE), 'utf8'));
}

function main() {
  const started = Date.now();
  const init = process.argv.includes('--init');
  const update = process.argv.includes('--update');
  const baseline = init ? {} : readBaseline();
  const findings = measure();
  const { added, fixed } = compare(baseline, findings);
  const next = init ? toBaseline(findings) : shrink(baseline, fixed);
  if (init || update) writeFileSync(path.join(REPO_ROOT, BASELINE_FILE), `${JSON.stringify(next, null, 2)}\n`);
  const counts = Object.entries(toBaseline(findings)).map(([kind, names]) => `${kind} ${names.length}`).join(', ') || 'none';
  console.log(`unused code: ${counts} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
  if (fixed.length) {
    const names = fixed.map((f) => f.name).join(', ');
    console.log(update ? `Dropped from ${BASELINE_FILE}: ${names}` : `No longer unused: ${names}. Run \`node scripts/unused-code.mjs --update\` to drop them from the list.`);
  }
  if (added.length && !init) {
    console.error(report(added, findings));
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
