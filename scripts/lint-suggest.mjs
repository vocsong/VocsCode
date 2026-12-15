#!/usr/bin/env node
/**
 * Fast, zero-dependency TypeScript-AST advisor for touched files.
 *
 * Surfaces local ratchet debt, determinism smells, React key smells, import alias opportunities,
 * and static-budget tightening opportunities without blocking normal edits.
 *
 *   node scripts/lint-suggest.mjs                  inspect git-changed + untracked files
 *   node scripts/lint-suggest.mjs <file1> [...]    inspect only the specified files
 *   --json                                         emit structured JSON
 *   --quiet                                        print nothing when there are 0 suggestions
 *   --strict                                       exit 1 if any suggestion is found (default: exit 0)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { compare, comparePerFile, countText, measure, METRICS, readBudget } from './static-budget.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..');

const STRICT_INDEX_BASELINE_FILE = 'scripts/strict-index-baseline.json';
const RATCHET_METRICS = ['asUnknownAs', 'nonNull', 'swallowedCatch', 'commentOnlyCatch'];
const DIFF_ROOTS = ['src/', 'relay/src/', 'scripts/', 'tests/'];
const DIFF_EXT = /\.(ts|tsx|mts|mjs)$/;
const LOCALE_METHODS = new Set(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']);
const INDEX_KEY_NAMES = new Set(['i', 'idx', 'index']);

const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const toPosix = (p) => p.replace(/\\/g, '/').replace(/^\.\//, '');
const isTestFile = (rel) =>
  rel.startsWith('tests/') ||
  /\.test\.(ts|tsx|mts|mjs)$/.test(rel) ||
  rel.split('/').includes('__tests__');
const isProdFile = (rel) => (rel.startsWith('src/') || rel.startsWith('relay/src/')) && !isTestFile(rel);
const isSharedProdFile = (rel) => rel.startsWith('src/shared/') && !isTestFile(rel);
const isReactFile = (rel) =>
  !isTestFile(rel) && (rel.endsWith('.tsx') || rel.startsWith('src/renderer/') || rel.startsWith('src/web/'));
const isRendererProdFile = (rel) => rel.startsWith('src/renderer/') && !isTestFile(rel);

const unwrap = (node) => {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
};

function isUndefinedExpr(node) {
  if (!node) return true;
  const e = unwrap(node);
  if (ts.isIdentifier(e) && e.text === 'undefined') return true;
  if (ts.isVoidExpression(e)) return true;
  return false;
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/** True when `Object.keys(...)` / `Object.entries(...)` is chained with `.sort(...)`/`.toSorted(...)` or only checks `.length`. */
function isSortedOrLengthOnly(callNode) {
  let cur = callNode;
  while (cur.parent) {
    const parent = cur.parent;
    if (ts.isParenthesizedExpression(parent)) {
      cur = parent;
      continue;
    }
    if (ts.isSpreadElement(parent) && parent.parent && ts.isArrayLiteralExpression(parent.parent)) {
      cur = parent.parent;
      continue;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.expression === cur) {
      const prop = parent.name.text;
      if (prop === 'length') return true;
      if (parent.parent && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
        if (prop === 'sort' || prop === 'toSorted') return true;
        cur = parent.parent;
        continue;
      }
    }
    break;
  }
  return false;
}

function isSerializationOrHashCall(node) {
  if (!ts.isCallExpression(node)) return false;
  const expr = node.expression;
  if (ts.isPropertyAccessExpression(expr)) {
    if (expr.name.text === 'stringify' && ts.isIdentifier(expr.expression) && expr.expression.text === 'JSON') return true;
    if (expr.name.text === 'createHash') return true;
  } else if (ts.isIdentifier(expr) && expr.text === 'createHash') {
    return true;
  }
  return false;
}

function scriptKindFor(relPath) {
  if (relPath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (relPath.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (relPath.endsWith('.mjs') || relPath.endsWith('.js')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function suggestSharedAlias(relPath, spec) {
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relPath), spec));
  if (resolved.startsWith('src/shared/')) return `@shared/${resolved.slice('src/shared/'.length)}`;
  const match = /(?:^|\/)shared\/(.+)$/.exec(spec);
  return match ? `@shared/${match[1]}` : '@shared/*';
}

function isDeepSharedRelativeImport(relPath, spec) {
  if (!/^(?:\.\.\/){3,}/.test(spec)) return false;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(relPath), spec));
  return resolved === 'src/shared' || resolved.startsWith('src/shared/') || /(?:^|\/)shared(?:\/|$)/.test(spec);
}

/**
 * Pure AST analysis of a single source file.
 * `options.strictIndexCount` supplies pre-counted strict-index-baseline entries for `relPath`.
 */
export function analyzeText(relPath, text, options = {}) {
  const file = toPosix(relPath);
  const suggestions = [];
  const prod = isProdFile(file);
  const sharedProd = isSharedProdFile(file);
  const react = isReactFile(file);
  const rendererProd = isRendererProdFile(file);

  if (!prod && !react && !rendererProd) return suggestions;

  // 1. Local ratchet debt (production files only)
  if (prod) {
    const counts = options.counts ?? countText(file, text);
    for (const metric of RATCHET_METRICS) {
      const n = counts[metric] ?? 0;
      if (n > 0) {
        const info = METRICS[metric];
        suggestions.push({
          file,
          category: 'ratchet',
          rule: `ratchet-${metric}`,
          message: `${n} existing ${info.label} in this file`,
          hint: `While editing, try to reduce them: ${info.fix}.`,
        });
      }
    }
    const strictIndexCount = options.strictIndexCount ?? 0;
    if (strictIndexCount > 0) {
      suggestions.push({
        file,
        category: 'ratchet',
        rule: 'strict-index-debt',
        message: `${strictIndexCount} strict-index baseline ${strictIndexCount === 1 ? 'entry' : 'entries'} in this file`,
        hint: 'Guard indexed lookups (e.g. `const item = arr[0]; if (!item) return;`) instead of using `!` or relying on the baseline.',
      });
    }
  }

  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file));

  let hasSerializationOrHash = false;
  const objectKeyNodes = [];

  const checkSpecifier = (specNode) => {
    if (!rendererProd || !specNode || !ts.isStringLiteralLike(specNode)) return;
    if (isDeepSharedRelativeImport(file, specNode.text)) {
      const alias = suggestSharedAlias(file, specNode.text);
      suggestions.push({
        file,
        line: lineOf(sf, specNode),
        category: 'imports',
        rule: 'deep-relative-import',
        message: `Deep relative import '${specNode.text}' reaches shared/`,
        hint: `Use '${alias}' (configured in tsconfig.web.json) instead of 3+ parent hops.`,
      });
    }
  };

  const visit = (node) => {
    if (prod) {
      if (isSerializationOrHashCall(node)) hasSerializationOrHash = true;

      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const callee = node.expression;
        const prop = callee.name.text;

        if ((prop === 'sort' || prop === 'toSorted') && node.arguments.length === 0) {
          suggestions.push({
            file,
            line: lineOf(sf, node),
            category: 'determinism',
            rule: 'bare-sort',
            message: `\`.${prop}()\` called without an explicit comparator`,
            hint: 'Pass an explicit comparator (e.g. `(a, b) => (a < b ? -1 : a > b ? 1 : 0)`) for deterministic ordering.',
          });
        } else if (prop === 'localeCompare' && (node.arguments.length < 2 || isUndefinedExpr(node.arguments[1]))) {
          suggestions.push({
            file,
            line: lineOf(sf, node),
            category: 'determinism',
            rule: 'unpinned-locale',
            message: '`.localeCompare()` called without a pinned locale',
            hint: "Pin an explicit locale (e.g. `'en-US'`) or use an ASCII comparator `(a, b) => (a < b ? -1 : a > b ? 1 : 0)` for cross-OS determinism.",
          });
        } else if (LOCALE_METHODS.has(prop) && (node.arguments.length === 0 || isUndefinedExpr(node.arguments[0]))) {
          suggestions.push({
            file,
            line: lineOf(sf, node),
            category: 'determinism',
            rule: 'unpinned-locale',
            message: `\`.${prop}()\` called without a pinned locale`,
            hint: "Pass an explicit locale (e.g. `'en-US'`) for cross-OS determinism.",
          });
        } else if (
          ts.isIdentifier(callee.expression) &&
          callee.expression.text === 'Intl' &&
          /^[A-Z]/.test(prop) &&
          (node.arguments.length === 0 || isUndefinedExpr(node.arguments[0]))
        ) {
          suggestions.push({
            file,
            line: lineOf(sf, node),
            category: 'determinism',
            rule: 'unpinned-locale',
            message: `\`Intl.${prop}()\` called without a pinned locale`,
            hint: "Pass an explicit locale (e.g. `'en-US'`) instead of relying on the host OS locale.",
          });
        } else if (
          ts.isIdentifier(callee.expression) &&
          callee.expression.text === 'Object' &&
          (prop === 'keys' || prop === 'entries')
        ) {
          objectKeyNodes.push({ node, prop });
        } else if (sharedProd && ts.isIdentifier(callee.expression)) {
          if (callee.expression.text === 'Date' && prop === 'now') {
            suggestions.push({
              file,
              line: lineOf(sf, node),
              category: 'determinism',
              rule: 'shared-nondeterminism',
              message: '`Date.now()` used inside `src/shared/`',
              hint: 'Inject a clock/timestamp parameter so `src/shared` stays pure and deterministic.',
            });
          } else if (callee.expression.text === 'Math' && prop === 'random') {
            suggestions.push({
              file,
              line: lineOf(sf, node),
              category: 'determinism',
              rule: 'shared-nondeterminism',
              message: '`Math.random()` used inside `src/shared/`',
              hint: 'Inject an RNG or seed parameter so `src/shared` stays pure and deterministic.',
            });
          }
        }
      } else if (ts.isNewExpression(node)) {
        const expr = node.expression;
        if (
          ts.isPropertyAccessExpression(expr) &&
          ts.isIdentifier(expr.expression) &&
          expr.expression.text === 'Intl' &&
          /^[A-Z]/.test(expr.name.text) &&
          (!node.arguments || node.arguments.length === 0 || isUndefinedExpr(node.arguments[0]))
        ) {
          suggestions.push({
            file,
            line: lineOf(sf, node),
            category: 'determinism',
            rule: 'unpinned-locale',
            message: `\`new Intl.${expr.name.text}()\` called without a pinned locale`,
            hint: "Pass an explicit locale (e.g. `'en-US'`) instead of relying on the host OS locale.",
          });
        } else if (
          sharedProd &&
          ts.isIdentifier(expr) &&
          expr.text === 'Date' &&
          (!node.arguments || node.arguments.length === 0)
        ) {
          suggestions.push({
            file,
            line: lineOf(sf, node),
            category: 'determinism',
            rule: 'shared-nondeterminism',
            message: '`new Date()` with no arguments used inside `src/shared/`',
            hint: 'Pass an explicit timestamp or inject a clock so `src/shared` stays pure and deterministic.',
          });
        }
      }
    }

    // 3. React consistency smells
    if (react && ts.isJsxAttribute(node) && ts.isIdentifier(node.name) && node.name.text === 'key') {
      const init = node.initializer;
      if (init && ts.isJsxExpression(init) && init.expression) {
        const expr = unwrap(init.expression);
        if (ts.isIdentifier(expr) && INDEX_KEY_NAMES.has(expr.text)) {
          suggestions.push({
            file,
            line: lineOf(sf, node),
            category: 'react',
            rule: 'array-index-key',
            message: `JSX \`key={${expr.text}}\` uses an array index`,
            hint: 'Use a stable domain identifier (e.g. item id or unique key) instead of the array index.',
          });
        }
      }
    }

    // 4. Import consistency smells
    if (rendererProd) {
      if (ts.isImportDeclaration(node)) checkSpecifier(node.moduleSpecifier);
      else if (ts.isExportDeclaration(node)) checkSpecifier(node.moduleSpecifier);
      else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) checkSpecifier(node.arguments[0]);
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  if (prod && hasSerializationOrHash) {
    for (const { node, prop } of objectKeyNodes) {
      if (!isSortedOrLengthOnly(node)) {
        suggestions.push({
          file,
          line: lineOf(sf, node),
          category: 'determinism',
          rule: 'unsorted-object-keys',
          message: `\`Object.${prop}()\` without \`.sort()\` in a file that serializes or hashes`,
          hint: 'Sort keys explicitly if this output is persisted, hashed, or compared across runs.',
        });
      }
    }
  }

  return suggestions;
}

/** Loads per-file entry counts from scripts/strict-index-baseline.json, returning `{}` if missing. */
export function loadStrictIndexCounts(root = REPO_ROOT) {
  const file = path.join(root, STRICT_INDEX_BASELINE_FILE);
  if (!existsSync(file)) return {};
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const counts = {};
    for (const entries of Object.values(raw.projects ?? {})) {
      if (!entries || typeof entries !== 'object') continue;
      for (const [key, value] of Object.entries(entries)) {
        const sep = key.indexOf('|');
        if (sep <= 0 || typeof value !== 'number') continue;
        const rel = toPosix(key.slice(0, sep));
        counts[rel] = (counts[rel] ?? 0) + value;
      }
    }
    return counts;
  } catch {
    return {};
  }
}

function git(root, args) {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

/** Changed + untracked source files since merge-base with `VOCS_CODE_TEST_BASE || 'origin/develop'`. */
export function changedFiles(root = REPO_ROOT) {
  const baseRef = process.env.VOCS_CODE_TEST_BASE || 'origin/develop';
  const base = git(root, ['merge-base', 'HEAD', baseRef])?.trim();
  const diffLines = base
    ? (git(root, ['diff', '--name-only', base]) ?? '').split('\n')
    : (git(root, ['diff', '--name-only', 'HEAD']) ?? '').split('\n');
  const untrackedLines = (git(root, ['ls-files', '--others', '--exclude-standard']) ?? '').split('\n');
  const unique = new Set();
  for (const raw of [...diffLines, ...untrackedLines]) {
    const rel = toPosix(raw.trim());
    if (!rel || !DIFF_EXT.test(rel)) continue;
    if (!DIFF_ROOTS.some((prefix) => rel.startsWith(prefix))) continue;
    if (existsSync(path.join(root, rel))) unique.add(rel);
  }
  return [...unique].sort(compareStrings);
}

/**
 * Fast check for static-budget slack (global or per-file) without re-parsing unchanged files
 * when `budget.fileCeilings` is available.
 */
function findBudgetSlack(root, measuredByFile) {
  let budget;
  try {
    budget = readBudget(root);
  } catch {
    return null;
  }
  if (!budget.fileCeilings) {
    const measured = measure(root, budget);
    const { slack } = compare(budget, measured.totals);
    if (!slack.length) return null;
    return {
      totalSlack: slack.map((s) => `${s.metric} (${s.count}/${s.ceiling})`),
      fileSlackCount: 0,
    };
  }

  const fileCeilings = budget.fileCeilings;
  const effectivePerFile = {};
  for (const [file, entry] of Object.entries(fileCeilings)) {
    if (measuredByFile[file]) {
      effectivePerFile[file] = measuredByFile[file];
    } else if (existsSync(path.join(root, file))) {
      effectivePerFile[file] = entry;
    }
    // Missing/deleted files are omitted so comparePerFile treats their counts as 0.
  }
  for (const [file, counts] of Object.entries(measuredByFile)) {
    if (!effectivePerFile[file]) effectivePerFile[file] = counts;
  }

  const { slack: fileSlack } = comparePerFile(budget, effectivePerFile);
  const totalSlack = [];
  for (const metric of Object.keys(METRICS)) {
    const ceiling = budget.ceilings?.[metric];
    if (typeof ceiling !== 'number' || ceiling <= 0) continue;
    let effectiveSum = 0;
    for (const counts of Object.values(effectivePerFile)) effectiveSum += counts?.[metric] ?? 0;
    if (effectiveSum < ceiling) totalSlack.push(`${metric} (${effectiveSum}/${ceiling})`);
  }

  if (!totalSlack.length && !fileSlack.length) return null;
  return { totalSlack, fileSlackCount: fileSlack.length };
}

/**
 * Inspects `files` (repo-relative or absolute paths) under `root` and returns structured suggestions.
 * Pass `{ checkBudgetSlack: true }` in repo diff mode to include static-budget tightening hints.
 */
export function suggestFiles(root = REPO_ROOT, files = [], options = {}) {
  const strictIndexCounts = options.strictIndexCounts ?? loadStrictIndexCounts(root);
  const readText = options.readText ?? ((rel) => readFileSync(path.join(root, rel), 'utf8'));
  const normalizedFiles = [];
  const seen = new Set();
  for (const raw of files) {
    // An absolute input keeps its spelling (a POSIX root may contain a literal backslash). A
    // relative input has both separators normalised before resolving so no `..` segment escapes.
    const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(root, raw.replace(/\\/g, '/'));
    const rel = toPosix(path.relative(path.resolve(root), resolved));
    if (!rel || /^\.\.(?:\/|$)/.test(rel) || path.isAbsolute(rel) || seen.has(rel)) continue;
    seen.add(rel);
    normalizedFiles.push(rel);
  }
  normalizedFiles.sort(compareStrings);

  const suggestions = [];
  const measuredByFile = {};
  for (const rel of normalizedFiles) {
    let text;
    try {
      text = readText(rel);
    } catch {
      continue;
    }
    if (text === undefined) continue;
    const counts = isProdFile(rel) ? countText(rel, text) : undefined;
    if (counts) measuredByFile[rel] = counts;
    const fileSuggestions = analyzeText(rel, text, {
      counts,
      strictIndexCount: strictIndexCounts[rel] ?? 0,
    });
    suggestions.push(...fileSuggestions);
  }

  if (options.checkBudgetSlack) {
    const slack = findBudgetSlack(root, measuredByFile);
    if (slack) {
      const details = [];
      if (slack.totalSlack.length) details.push(`totals below ceiling: ${slack.totalSlack.join(', ')}`);
      if (slack.fileSlackCount > 0) details.push(`${slack.fileSlackCount} per-file ${slack.fileSlackCount === 1 ? 'ceiling' : 'ceilings'} can be lowered`);
      suggestions.push({
        file: '',
        category: 'budget',
        rule: 'budget-slack',
        message: `Static budget has room to tighten (${details.join('; ')})`,
        hint: 'Run node scripts/static-budget.mjs --update to tighten ceilings',
      });
    }
  }

  return { files: normalizedFiles, suggestions };
}

/** Formats a `suggestFiles` result for human terminal output. */
export function formatReport(result) {
  const { files, suggestions } = result;
  if (!suggestions.length) {
    return `lint-suggest: 0 suggestions across ${files.length} ${files.length === 1 ? 'file' : 'files'}.`;
  }
  const byFile = new Map();
  for (const s of suggestions) {
    const key = s.file || '[budget]';
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push(s);
  }
  const keys = [...byFile.keys()].sort((a, b) => {
    if (a === '[budget]') return 1;
    if (b === '[budget]') return -1;
    return compareStrings(a, b);
  });
  const lines = [];
  for (const key of keys) {
    lines.push(key);
    for (const s of byFile.get(key)) {
      const loc = s.line ? `:${s.line}` : '';
      lines.push(`  ${s.file ? `${s.file}${loc} ` : ''}[${s.category}/${s.rule}] ${s.message}`);
      lines.push(`    -> ${s.hint}`);
    }
  }
  lines.push(`lint-suggest: ${suggestions.length} ${suggestions.length === 1 ? 'suggestion' : 'suggestions'} across ${files.length} ${files.length === 1 ? 'file' : 'files'}.`);
  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  let json = false;
  let quiet = false;
  let strict = false;
  const explicitFiles = [];
  for (const arg of args) {
    if (arg === '--json') json = true;
    else if (arg === '--quiet') quiet = true;
    else if (arg === '--strict') strict = true;
    else if (!arg.startsWith('-')) explicitFiles.push(arg);
  }
  const diffMode = explicitFiles.length === 0;
  const targetFiles = diffMode ? changedFiles(REPO_ROOT) : explicitFiles;
  const result = suggestFiles(REPO_ROOT, targetFiles, { checkBudgetSlack: diffMode });

  if (result.suggestions.length === 0 && quiet) return;
  if (json) console.log(JSON.stringify(result, null, 2));
  else console.log(formatReport(result));

  if (strict && result.suggestions.length > 0) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
