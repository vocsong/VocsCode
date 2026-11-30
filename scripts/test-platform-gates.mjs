/**
 * Static facts about how test files gate their cases, read from the TypeScript AST.
 *
 * - A test registered inside an `if` (or `&&` / `?:`) at collection time does not exist on the
 *   other branch, so no report shows it skipped and the no-skip guards cannot see it. Gate cases
 *   with `it.runIf` / `it.skipIf` (or `describe.*`) instead. A deliberate exception carries a
 *   `// conditional-registration: <reason>` comment on the line above.
 * - Those gates are the only skips an offline no-skip check accepts: a case gated to the other
 *   platform, or to an opt-in environment variable. Anything else that skips still fails.
 * - Files with a Windows-only case make up the Windows offline CI job, so those cases run somewhere.
 *
 * CLI: `node scripts/test-platform-gates.mjs --windows` prints the Windows offline file list.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const REGISTER = new Set(['it', 'test', 'describe', 'suite']);
const TEST_BODY = new Set(['it', 'test']);
const MARKER = /conditional-registration:\s*\S/;
const WIN = /^(?:process\.platform===(['"])win32\1|(isWin|isWindows|IS_WIN|IS_WINDOWS))$/;
const NOT_WIN = /^(?:process\.platform!==(['"])win32\1|!(isWin|isWindows|IS_WIN|IS_WINDOWS))$/;
const PLATFORM = /platform|win32|isWin|IS_WIN|darwin|linux/i;
/** Suites that need Electron, a provider, an installed runtime or a deployment. */
const OPT_IN = /^tests\/(?:e2e\.|smoke\.)|\.integration\.test\.tsx?$/;

/** Offline files the Windows job runs without a Windows gate of their own. */
export const WINDOWS_ALSO = {
  'tests/new-session-dialog.test.tsx': 'carried over from the hand-picked list: the dialog on a real Windows host',
};

/** @typedef {'windows' | 'posix' | 'other' | 'unclassified'} GateKind */
/** @typedef {{ line: number, kind: GateKind, condition: string, title: RegExp }} Gate */

/** @param {ts.Node} expr */
function rootName(expr) {
  while (ts.isCallExpression(expr) || ts.isPropertyAccessExpression(expr)) expr = expr.expression;
  return ts.isIdentifier(expr) ? expr.text : undefined;
}

/** @param {ts.Node} node */
function isRegistration(node) {
  return ts.isCallExpression(node) && REGISTER.has(rootName(node.expression) ?? '');
}

/** @param {ts.Node} node @returns {boolean} */
function containsRegistration(node) {
  return isRegistration(node) || (ts.forEachChild(node, containsRegistration) ?? false);
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The title a registration gives its case, as a regex: each/printf and template holes match anything. */
function titlePattern(name, each) {
  const literal = (text) => {
    let out = escape(text).replace(/%[sdifjoO#]/g, '.*');
    if (each) out = out.replace(/\\\$[\w.]+/g, '.*');
    return out;
  };
  let source = '.*';
  if (name && (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name))) source = literal(name.text);
  else if (name && ts.isTemplateExpression(name)) source = literal(name.head.text) + name.templateSpans.map((span) => `.*${literal(span.literal.text)}`).join('');
  return new RegExp(`^${source}$`);
}

/**
 * @param {string} source
 * @param {string} [fileName]
 * @returns {{ conditional: { line: number, text: string }[], gates: Gate[] }}
 */
export function scanTestSource(source, fileName = 'test.ts') {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const conditional = [];
  const gates = [];
  const lineOf = (node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const marked = (node) => (ts.getLeadingCommentRanges(source, node.getFullStart()) ?? []).some((range) => MARKER.test(source.slice(range.pos, range.end)));
  /** A boolean alias is trusted only when the file defines it from process.platform. */
  const defines = (name) => new RegExp(`\\b${name}\\s*=\\s*process\\.platform\\s*===\\s*['"]win32['"]`).test(source);

  /** @param {ts.CallExpression} call */
  function classify(call) {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee) || !['runIf', 'skipIf'].includes(callee.name.text) || !REGISTER.has(rootName(callee) ?? '')) return;
    const arg = call.arguments[0];
    if (!arg) return;
    const condition = arg.getText(file).replace(/\s+/g, '');
    const win = WIN.exec(condition);
    const notWin = NOT_WIN.exec(condition);
    const alias = win?.[2] ?? notWin?.[2];
    /** @type {GateKind} */
    let kind = 'other';
    if ((win || notWin) && (!alias || defines(alias))) kind = (callee.name.text === 'runIf') === Boolean(win) ? 'windows' : 'posix';
    else if (PLATFORM.test(condition)) kind = 'unclassified';
    // Climb from the gate to the call that names the case: gate(...)(name), gate(...).each(t)(name).
    let node = call;
    let each = false;
    while (node.parent && (ts.isCallExpression(node.parent) || ts.isPropertyAccessExpression(node.parent)) && node.parent.expression === node) {
      node = node.parent;
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'each') each = true;
    }
    const name = node !== call && ts.isCallExpression(node) ? node.arguments[0] : undefined;
    gates.push({ line: lineOf(call), kind, condition, title: titlePattern(name, each) });
  }

  /** @param {ts.Node} node */
  function visit(node) {
    if (ts.isCallExpression(node)) classify(node);
    if (isRegistration(node) && TEST_BODY.has(rootName(node.expression) ?? '')) {
      // A test body runs after collection, so an `if` there is ordinary test logic. Still classify
      // chained gates like it.runIf(cond).each(...)(...) by walking the callee only.
      let callee = node.expression;
      while (ts.isCallExpression(callee) || ts.isPropertyAccessExpression(callee)) {
        if (ts.isCallExpression(callee) && callee !== node) classify(callee);
        callee = callee.expression;
      }
      return;
    }
    const guarded = ts.isIfStatement(node)
      ? containsRegistration(node.thenStatement) || (node.elseStatement ? containsRegistration(node.elseStatement) : false)
      : ts.isConditionalExpression(node)
        ? containsRegistration(node.whenTrue) || containsRegistration(node.whenFalse)
        : ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)
          ? containsRegistration(node.right)
          : false;
    if (guarded) {
      const statement = ts.isIfStatement(node) ? node : (ts.findAncestor(node, ts.isExpressionStatement) ?? node);
      if (!marked(statement)) conditional.push({ line: lineOf(node), text: node.getText(file).split('\n')[0].slice(0, 120) });
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return { conditional, gates };
}

/**
 * Which gates may legitimately skip on this platform: cases gated to the other platform and cases
 * gated on anything that is not a platform (an opt-in environment variable).
 * @param {Gate[]} gates
 * @param {NodeJS.Platform} [platform]
 */
export function skippableGates(gates, platform = process.platform) {
  const away = platform === 'win32' ? 'posix' : 'windows';
  return gates.filter((gate) => gate.kind === away || gate.kind === 'other');
}

/**
 * A predicate for the report validator: a skipped case is expected only when a gate in its own
 * file names it or one of its describe blocks.
 * @param {string} root
 * @param {NodeJS.Platform} [platform]
 * @returns {(test: { file?: string, title?: string, ancestorTitles?: string[] }) => boolean}
 */
export function expectedSkip(root, platform = process.platform) {
  const byFile = new Map();
  const titlesFor = (file) => {
    const abs = path.resolve(root, file);
    if (!byFile.has(abs)) {
      let titles = [];
      try { titles = skippableGates(scanTestSource(readFileSync(abs, 'utf8'), abs).gates, platform).map((gate) => gate.title); } catch { /* unreadable: nothing expected */ }
      byFile.set(abs, titles);
    }
    return byFile.get(abs);
  };
  return (test) => {
    if (!test.file) return false;
    const names = [test.title, ...(test.ancestorTitles ?? [])].filter((name) => typeof name === 'string');
    return titlesFor(test.file).some((title) => names.some((name) => title.test(name)));
  };
}

/** Every Vitest file under tests/, repo-relative with forward slashes. */
export function testFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) { if (entry.name !== 'node_modules' && entry.name !== 'artifacts') walk(rel); }
      else if (/\.test\.tsx?$/.test(entry.name)) out.push(rel);
    }
  };
  walk('tests');
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The Windows offline job's files: every offline file with a Windows-only case, plus WINDOWS_ALSO. */
export function windowsOfflineFiles(root) {
  return testFiles(root).filter((file) => !OPT_IN.test(file) && (
    Object.hasOwn(WINDOWS_ALSO, file) ||
    scanTestSource(readFileSync(path.join(root, file), 'utf8'), file).gates.some((gate) => gate.kind === 'windows')
  ));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  if (process.argv[2] !== '--windows') {
    console.error('usage: node scripts/test-platform-gates.mjs --windows');
    process.exit(2);
  }
  console.log(windowsOfflineFiles(root).join('\n'));
}
