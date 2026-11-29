#!/usr/bin/env node
/**
 * Escape-hatch budget for production TypeScript (src/ and relay/src, tests excluded).
 *
 * Counts the type-system and error-handling escape hatches with the TypeScript AST and compares
 * them with the ceilings in scripts/static-budget.json. A count above its ceiling fails; a count
 * below it passes and says so, so the ceiling can be lowered with `--update` (which only ever
 * lowers). Raising a ceiling is a hand edit to the JSON that a reviewer sees.
 *
 *   node scripts/static-budget.mjs            check, exit 1 on a rise
 *   node scripts/static-budget.mjs --update   lower ceilings to today's counts
 *
 * tests/static-budget.test.ts runs the same check in the develop PR gate.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..');
export const BUDGET_FILE = 'scripts/static-budget.json';

/** What each metric counts and how to bring it down; shown when a ceiling is exceeded. */
export const METRICS = {
  asUnknownAs: { label: '`as unknown as` double casts', fix: 'narrow with a type guard or parse the value (zod) instead of re-casting' },
  nonNull: { label: 'non-null assertions (`x!`)', fix: 'check the value (if/early return, `??`) so a missing value fails visibly' },
  swallowedCatch: { label: 'swallowing `.catch(() => undefined | null | false | {} | [] | void 0)`', fix: 'log or surface the failure, or handle the specific error you expect' },
  commentOnlyCatch: { label: 'catch blocks that only hold a comment', fix: 'handle or log the error; keep a comment-only catch only where ignoring is the contract' },
  emptyCatch: { label: 'empty catch blocks', fix: 'handle or log the error, or at least say in a comment why it is safe to ignore' },
  any: { label: '`any` types', fix: 'use `unknown` and narrow, or a precise type' },
  tsIgnore: { label: '`@ts-ignore` comments', fix: 'fix the type error' },
  tsExpectError: { label: '`@ts-expect-error` comments', fix: 'fix the type error' },
  consoleLog: { label: '`console.log` outside the logger', fix: 'use the app logger (src/main/log.ts) or remove the debug output' },
};

const SOURCE_EXT = /\.(ts|tsx|mts|cts)$/;
const isTestFile = (rel) => /\.test\.(ts|tsx)$/.test(rel) || rel.split('/').includes('__tests__');

/** Production source files under the configured scope, as repo-relative POSIX paths. */
export function listFiles(root, scope) {
  const out = [];
  const walk = (rel) => {
    let entries;
    try { entries = readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(child); }
      else if (SOURCE_EXT.test(entry.name) && !isTestFile(child)) out.push(child);
    }
  };
  for (const dir of scope) walk(dir);
  return out.sort();
}

const unwrap = (node) => { while (ts.isParenthesizedExpression(node)) node = node.expression; return node; };

/** True for the bodies a swallowing `.catch` handler returns: nothing, undefined, null, false, {}, [] or void 0. */
function isSwallowBody(body) {
  if (ts.isBlock(body)) return body.statements.length === 0;
  const e = unwrap(body);
  if (ts.isIdentifier(e)) return e.text === 'undefined';
  if (e.kind === ts.SyntaxKind.NullKeyword || e.kind === ts.SyntaxKind.FalseKeyword) return true;
  if (ts.isObjectLiteralExpression(e)) return e.properties.length === 0;
  if (ts.isArrayLiteralExpression(e)) return e.elements.length === 0;
  if (ts.isVoidExpression(e)) return ts.isLiteralExpression(unwrap(e.expression));
  return false;
}

/** Counts every metric in one source text. `consoleLog` is reported raw; the caller exempts logger files. */
export function countText(fileName, text) {
  const counts = Object.fromEntries(Object.keys(METRICS).map((k) => [k, 0]));
  const kind = fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const visit = (node) => {
    if (ts.isAsExpression(node) && node.type.kind !== ts.SyntaxKind.UnknownKeyword) {
      const inner = unwrap(node.expression);
      if (ts.isAsExpression(inner) && inner.type.kind === ts.SyntaxKind.UnknownKeyword) counts.asUnknownAs++;
    } else if (ts.isNonNullExpression(node)) {
      counts.nonNull++;
    } else if (node.kind === ts.SyntaxKind.AnyKeyword) {
      counts.any++;
    } else if (ts.isCatchClause(node)) {
      if (node.block.statements.length === 0) {
        const inner = text.slice(node.block.getStart(sf) + 1, node.block.getEnd() - 1);
        if (/\/\/|\/\*/.test(inner)) counts.commentOnlyCatch++;
        else counts.emptyCatch++;
      }
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const callee = node.expression;
      if (callee.name.text === 'catch' && node.arguments.length === 1) {
        const handler = unwrap(node.arguments[0]);
        if ((ts.isArrowFunction(handler) || ts.isFunctionExpression(handler)) && isSwallowBody(handler.body)) counts.swallowedCatch++;
      } else if (callee.name.text === 'log' && ts.isIdentifier(callee.expression) && callee.expression.text === 'console') {
        counts.consoleLog++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  // Directive comments: scan comment ranges only, so a string that mentions them is not counted.
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
      const comment = scanner.getTokenText();
      if (/@ts-ignore\b/.test(comment)) counts.tsIgnore++;
      if (/@ts-expect-error\b/.test(comment)) counts.tsExpectError++;
    }
  }
  return counts;
}

export function readBudget(root = REPO_ROOT) {
  return JSON.parse(readFileSync(path.join(root, BUDGET_FILE), 'utf8'));
}

/** Per-file and total counts for the tree at `root` (or for supplied file texts). */
export function measure(root, budget, readText = (rel) => readFileSync(path.join(root, rel), 'utf8'), files = listFiles(root, budget.scope)) {
  const loggers = new Set(budget.loggerFiles ?? []);
  const totals = Object.fromEntries(Object.keys(METRICS).map((k) => [k, 0]));
  const perFile = {};
  for (const rel of files) {
    let text;
    try { text = readText(rel); } catch { continue; }
    if (text === undefined) continue;
    const counts = countText(rel, text);
    if (loggers.has(rel)) counts.consoleLog = 0;
    perFile[rel] = counts;
    for (const key of Object.keys(totals)) totals[key] += counts[key];
  }
  return { totals, perFile };
}

function git(root, args) {
  try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return undefined; }
}

/** Files whose count of `metric` went up since the merge base, so a failure names the culprits. */
function risesSinceBase(root, budget, metric, perFile) {
  const baseRef = process.env.VOCS_CODE_TEST_BASE || 'origin/develop';
  const base = git(root, ['merge-base', 'HEAD', baseRef])?.trim();
  if (!base) return undefined;
  const changed = new Set([
    ...(git(root, ['diff', '--name-only', base]) ?? '').split('\n'),
    ...(git(root, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n'),
  ].map((s) => s.trim()).filter((rel) => rel && budget.scope.some((dir) => rel.startsWith(`${dir}/`)) && SOURCE_EXT.test(rel) && !isTestFile(rel)));
  const before = measure(root, budget, (rel) => git(root, ['show', `${base}:${rel}`]), [...changed]).perFile;
  const rises = [];
  for (const rel of changed) {
    const now = perFile[rel]?.[metric] ?? 0;
    const then = before[rel]?.[metric] ?? 0;
    if (now > then) rises.push({ file: rel, from: then, to: now });
  }
  return rises.sort((a, b) => (b.to - b.from) - (a.to - a.from));
}

/** Compares a measurement with the ceilings. Returns failures (rises) and slack (room to lower). */
export function compare(budget, totals) {
  const failures = [];
  const slack = [];
  for (const key of Object.keys(METRICS)) {
    const ceiling = budget.ceilings[key];
    if (typeof ceiling !== 'number') { failures.push({ metric: key, count: totals[key], ceiling: undefined }); continue; }
    if (totals[key] > ceiling) failures.push({ metric: key, count: totals[key], ceiling });
    else if (totals[key] < ceiling) slack.push({ metric: key, count: totals[key], ceiling });
  }
  return { failures, slack };
}

/** Human-readable failure report naming the files that pushed each metric over its ceiling. */
export function report(root, budget, measured, failures) {
  const lines = [];
  for (const { metric, count, ceiling } of failures) {
    const info = METRICS[metric];
    if (ceiling === undefined) { lines.push(`${metric}: no ceiling in ${BUDGET_FILE}; add one.`); continue; }
    lines.push(`${info.label}: ${count}, ceiling ${ceiling} (+${count - ceiling}).`);
    const rises = risesSinceBase(root, budget, metric, measured.perFile);
    const named = rises?.length
      ? rises.map((r) => `  ${r.file}: ${r.from} -> ${r.to}`)
      : Object.entries(measured.perFile).filter(([, c]) => c[metric] > 0).sort((a, b) => b[1][metric] - a[1][metric]).slice(0, 15)
        .map(([file, c]) => `  ${file}: ${c[metric]}`);
    lines.push(rises?.length ? 'Files that added them since the merge base:' : 'Files that contain them:', ...named);
    lines.push(`To fix: ${info.fix}.`);
  }
  lines.push(`If an addition is genuinely needed, raise the ceiling in ${BUDGET_FILE} in the same PR and say why in the PR description.`);
  return lines.join('\n');
}

function main() {
  const root = REPO_ROOT;
  const budget = readBudget(root);
  const measured = measure(root, budget);
  const { failures, slack } = compare(budget, measured.totals);
  if (process.argv.includes('--update')) {
    for (const { metric, count } of slack) budget.ceilings[metric] = count;
    writeFileSync(path.join(root, BUDGET_FILE), `${JSON.stringify(budget, null, 2)}\n`);
    console.log(slack.length ? `Lowered: ${slack.map((s) => `${s.metric} ${s.ceiling} -> ${s.count}`).join(', ')}` : 'Nothing to lower.');
    if (failures.length) { console.error(report(root, budget, measured, failures)); process.exitCode = 1; }
    return;
  }
  for (const key of Object.keys(METRICS)) console.log(`${key.padEnd(17)} ${String(measured.totals[key]).padStart(4)} / ${budget.ceilings[key]}`);
  if (slack.length) console.log(`Below the ceiling: ${slack.map((s) => s.metric).join(', ')}. Run \`node scripts/static-budget.mjs --update\` to lower it.`);
  if (failures.length) { console.error(report(root, budget, measured, failures)); process.exitCode = 1; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
