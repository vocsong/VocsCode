#!/usr/bin/env node
/**
 * Import-graph check for production TypeScript (src/ and relay/src, tests excluded).
 *
 * Resolves every import with the TypeScript resolver and the tsconfig that owns the file (so
 * `@shared/*`, `@renderer/*` and `@web/*` resolve as the compiler sees them), then enforces:
 *   - no runtime import cycles (`import type`, `export type` and `import('x').T` are type-only;
 *     `import { type A }` still loads the module under verbatimModuleSyntax, so it counts);
 *   - src/shared imports only src/shared and packages, and never `node:*`, a Node built-in or
 *     `electron` at runtime;
 *   - src/renderer and src/web never import src/main or src/preload, or load Node built-ins or
 *     Electron at runtime;
 *   - adapters under src/main/harness and the plain Node worker never import `electron`;
 *   - in src/main, only the Electron shell modules in MAIN_ELECTRON_IMPORTERS import `electron`, so
 *     the rest of the main process stays loadable in plain Node (tests, a future headless host);
 *   - src/web imports from src/renderer only the modules in WEB_RENDERER_ALLOWLIST.
 *
 *   node scripts/check-imports.mjs   exit 1 and list every violation
 *
 * tests/import-graph.test.ts runs the same check in the develop PR gate.
 */
import { builtinModules } from 'node:module';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(here, '..');

/** The renderer modules the web dashboard may reuse. Add to it deliberately, in review. */
export const WEB_RENDERER_ALLOWLIST = [
  'src/renderer/src/format.ts',
  'src/renderer/src/store.ts',
  'src/renderer/src/components/ui.tsx',
  'src/renderer/src/components/analytics/ActivityTab.tsx',
  'src/renderer/src/components/analytics/AnalyticsView.tsx',
  'src/renderer/src/components/analytics/charts.tsx',
  'src/renderer/src/components/analytics/CodeTab.tsx',
  'src/renderer/src/components/analytics/env.tsx',
  'src/renderer/src/components/analytics/model.ts',
  'src/renderer/src/components/analytics/OverviewTab.tsx',
  'src/renderer/src/components/analytics/ReliabilityTab.tsx',
  'src/renderer/src/components/analytics/SpendTab.tsx',
  'src/renderer/src/components/analytics/TokensTab.tsx',
];

/** The src/main modules that are the Electron shell. Everything else in src/main stays Electron-free;
 *  hand a new module what it needs from one of these instead of adding it here. */
export const MAIN_ELECTRON_IMPORTERS = [
  'src/main/index.ts',
  'src/main/ipc.ts',
  'src/main/secrets.ts',
  'src/main/window.ts',
  'src/main/windows-shell-identity.ts',
];

/** The renderer entry: everything statically reachable from it is parsed before the window paints. */
export const RENDERER_ENTRY = 'src/renderer/src/main.tsx';

/**
 * Modules that must stay off the renderer's first-paint import graph because of what they cost to
 * parse, not because of where they sit in the layers. Each is behind an explicit navigation — a
 * non-chat view, a dialog, a panel tab — so its chunk is read on demand. Reachability is computed
 * over static value imports only; a dynamic import is a chunk boundary, so it does not count.
 */
export const FIRST_PAINT_DEFERRED = [
  // xterm.js and its addons — the terminal panel and the shortcuts that open it.
  'src/renderer/src/terminal/host.ts',
  // The automation schema, which pulls zod, and the local-control wire beside it.
  'src/shared/control.ts',
  'src/shared/local-control.ts',
  // Views reached only by switching the main pane.
  'src/renderer/src/components/SettingsView.tsx',
  'src/renderer/src/components/AnalyticsDashboard.tsx',
  'src/renderer/src/components/SkillsView.tsx',
  'src/renderer/src/components/McpView.tsx',
  'src/renderer/src/components/analytics/charts.tsx',
  'src/renderer/src/components/analytics/model.ts',
  // Dialogs and overlays reached only by opening them.
  'src/renderer/src/components/NewSessionDialog.tsx',
  'src/renderer/src/components/HousekeepDialog.tsx',
  'src/renderer/src/components/OnboardingWizard.tsx',
  'src/renderer/src/components/FilePreviewPane.tsx',
  'src/renderer/src/components/bots/BotsView.tsx',
  'src/renderer/src/components/Vesta.tsx',
  // Panel tabs other than the default Changes view.
  'src/renderer/src/components/KnowledgeTab.tsx',
  'src/renderer/src/components/ProcessesTab.tsx',
  'src/renderer/src/components/SessionUsage.tsx',
];

const SCOPE = ['src', 'relay/src'];
const SOURCE_EXT = /\.(ts|tsx|mts|cts)$/;
const isTestFile = (rel) => /\.test\.(ts|tsx)$/.test(rel);
const NODE_BUILTINS = new Set(builtinModules.flatMap((m) => [m, m.split('/')[0]]));
const toPosix = (p) => p.split(path.sep).join('/');
const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function listFiles(root) {
  const out = [];
  const walk = (rel) => {
    let entries;
    try { entries = readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(child); }
      else if (SOURCE_EXT.test(entry.name) && !isTestFile(child)) out.push(child);
    }
  };
  for (const dir of SCOPE) walk(dir);
  return out.sort(compareStrings);
}

/** The tsconfig whose compiler options (paths, resolution) apply to a source file. */
function tsconfigFor(rel) {
  if (rel.startsWith('relay/')) return 'relay/tsconfig.json';
  if (rel.startsWith('src/renderer/') || rel.startsWith('src/web/')) return 'tsconfig.web.json';
  return 'tsconfig.node.json';
}

function loadOptions(root, configRel) {
  const file = path.join(root, configRel);
  if (!existsSync(file)) return { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, allowImportingTsExtensions: true, noEmit: true };
  const read = ts.readConfigFile(file, ts.sys.readFile);
  return ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(file)).options;
}

// Match an exact alias first, then the wildcard with the longest matching prefix, like tsc.
function aliasTargets(spec, paths = {}) {
  if (Object.hasOwn(paths, spec)) return paths[spec];
  let best;
  let prefixLength = -1;
  let capture;
  for (const pattern of Object.keys(paths)) {
    const star = pattern.indexOf('*');
    if (star <= prefixLength || star !== pattern.lastIndexOf('*') || spec.length < pattern.length - 1) continue;
    const suffix = pattern.slice(star + 1);
    if (!spec.startsWith(pattern.slice(0, star)) || !spec.endsWith(suffix)) continue;
    best = pattern;
    prefixLength = star;
    capture = spec.slice(star, spec.length - suffix.length);
  }
  return best === undefined ? undefined : paths[best].map((target) => target.replace('*', () => capture));
}

/** Every module reference in a file, with whether it can load the module at runtime. */
export function importsOf(fileName, text) {
  const kind = fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, kind);
  const found = [];
  const add = (node, typeOnly, dynamic = false) => {
    if (node && ts.isStringLiteralLike(node)) found.push({ spec: node.text, typeOnly, dynamic, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, !!node.importClause?.isTypeOnly);
    else if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, node.isTypeOnly);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) add(node.moduleReference.expression, node.isTypeOnly);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal, true);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      let specifier = node.arguments[0];
      while (specifier && ts.isParenthesizedExpression(specifier)) specifier = specifier.expression;
      // A dynamic import is a chunk boundary, not first-paint work.
      add(specifier, false, true);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/**
 * Builds the resolved graph. Each edge is { from, to?, spec, typeOnly, line, external, unresolved }.
 * `to` is a repo-relative path for in-repo targets (TypeScript or asset files).
 */
export function buildGraph(root = REPO_ROOT, files = listFiles(root)) {
  const options = new Map();
  const cache = new Map();
  const edges = [];
  for (const rel of files) {
    const configRel = tsconfigFor(rel);
    if (!options.has(configRel)) options.set(configRel, loadOptions(root, configRel));
    const compilerOptions = options.get(configRel);
    const abs = path.join(root, rel);
    for (const ref of importsOf(rel, readFileSync(abs, 'utf8'))) {
      const spec = ref.spec.replace(/\?.*$/, '');
      const edge = { from: rel, spec: ref.spec, typeOnly: ref.typeOnly, dynamic: ref.dynamic, line: ref.line, external: false, unresolved: false };
      const key = `${configRel}\0${path.dirname(abs)}\0${spec}`;
      let target = cache.get(key);
      if (target === undefined) {
        const resolved = ts.resolveModuleName(spec, abs, compilerOptions, ts.sys).resolvedModule;
        if (resolved && !resolved.isExternalLibraryImport) target = { to: toPosix(path.relative(root, resolved.resolvedFileName)) };
        else if (resolved) target = { external: true };
        else {
          // Vite accepts assets the TypeScript resolver doesn't see, including aliased imports.
          const aliasBase = compilerOptions.baseUrl ?? compilerOptions.pathsBasePath ?? path.dirname(path.join(root, configRel));
          const candidates = spec.startsWith('.') || spec.startsWith('/')
            ? [path.resolve(path.dirname(abs), spec)]
            : aliasTargets(spec, compilerOptions.paths)?.map((target) => path.resolve(aliasBase, target));
          const asset = candidates?.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
          target = asset ? { to: toPosix(path.relative(root, asset)) } : candidates ? { unresolved: true } : { external: true };
        }
        cache.set(key, target);
      }
      Object.assign(edge, target);
      if (edge.to && (/^\.\.(?:\/|$)/.test(edge.to) || edge.to.includes('node_modules/'))) { delete edge.to; edge.external = true; }
      edges.push(edge);
    }
  }
  return { files, edges };
}

const under = (rel, dir) => rel === dir || rel.startsWith(`${dir}/`);
const bare = (spec) => spec.replace(/^node:/, '');

/** Layer violations, one entry per offending import. */
export function layerViolations(edges, allowlist = WEB_RENDERER_ALLOWLIST, electronImporters = MAIN_ELECTRON_IMPORTERS) {
  const allowed = new Set(allowlist);
  const shell = new Set(electronImporters);
  const out = [];
  const flag = (edge, rule) => out.push({ rule, from: edge.from, line: edge.line, spec: edge.spec, to: edge.to });
  for (const edge of edges) {
    const { from, to, spec, typeOnly } = edge;
    const layer = ['src/shared', 'src/renderer', 'src/web'].find((dir) => under(from, dir));
    const moduleId = spec.split('?')[0];
    const electron = moduleId === 'electron' || moduleId.startsWith('electron/');
    if (layer === 'src/shared' && to && !under(to, 'src/shared') && SOURCE_EXT.test(to)) flag(edge, 'src/shared imports only src/shared');
    if (layer && !typeOnly && edge.external && (moduleId.startsWith('node:') || NODE_BUILTINS.has(bare(moduleId).split('/')[0]) || electron)) {
      flag(edge, `${layer} never loads node:*, a Node built-in or electron at runtime`);
    }
    if ((layer === 'src/renderer' || layer === 'src/web') && to && (under(to, 'src/main') || under(to, 'src/preload'))) {
      flag(edge, `${layer} never imports src/main or src/preload`);
    }
    if (under(from, 'src/engine-worker') && electron) flag(edge, 'the engine worker never imports electron');
    if (under(from, 'src/main/harness') && electron) flag(edge, 'harness adapters never import electron');
    else if (under(from, 'src/main') && electron && !shell.has(from)) flag(edge, 'only the src/main Electron shell modules import electron');
    if (under(from, 'src/web') && to && under(to, 'src/renderer') && !allowed.has(to)) flag(edge, 'src/web imports only allowlisted src/renderer modules');
    if (edge.unresolved) flag(edge, 'import does not resolve');
  }
  return out;
}

/**
 * Modules the entry parses before it can paint: static value imports, transitively. A type-only edge
 * and a dynamic-import edge both stop the walk, because neither loads the module on the first paint.
 */
export function firstPaintModules(edges, entry = RENDERER_ENTRY) {
  const out = new Map();
  const graph = new Map();
  for (const e of edges) {
    if (e.typeOnly || e.dynamic || !e.to || !SOURCE_EXT.test(e.to)) continue;
    if (!graph.has(e.from)) graph.set(e.from, []);
    graph.get(e.from).push(e);
  }
  const queue = [entry];
  while (queue.length) {
    const from = queue.shift();
    for (const edge of graph.get(from) ?? []) {
      if (out.has(edge.to)) continue;
      // The first edge that reaches a module is the one a reviewer needs to see.
      out.set(edge.to, edge);
      queue.push(edge.to);
    }
  }
  return out;
}

/** Deferred modules the renderer still loads statically, one entry per offending import. */
export function firstPaintViolations(edges, entry = RENDERER_ENTRY, deferred = FIRST_PAINT_DEFERRED) {
  const eager = firstPaintModules(edges, entry);
  return deferred.flatMap((deferredModule) => {
    const edge = eager.get(deferredModule);
    return edge ? [{ rule: 'loads on first paint; reach it lazily instead', from: edge.from, line: edge.line, spec: edge.spec, to: deferredModule }] : [];
  });
}

/** Runtime import cycles (strongly connected components), each as one example path. */
export function cycles(edges) {
  const graph = new Map();
  for (const e of edges) {
    if (e.typeOnly || !e.to || !SOURCE_EXT.test(e.to)) continue;
    if (!graph.has(e.from)) graph.set(e.from, new Set());
    graph.get(e.from).add(e.to);
  }
  // Tarjan's algorithm, iterative so deep chains cannot overflow the stack.
  let index = 0;
  const idx = new Map(); const low = new Map(); const onStack = new Set(); const stack = []; const sccs = [];
  for (const start of graph.keys()) {
    if (idx.has(start)) continue;
    const work = [[start, [...(graph.get(start) ?? [])], 0]];
    idx.set(start, index); low.set(start, index); index++; stack.push(start); onStack.add(start);
    while (work.length) {
      const frame = work[work.length - 1];
      const [node, next] = frame;
      if (frame[2] < next.length) {
        const child = next[frame[2]++];
        if (!idx.has(child)) {
          idx.set(child, index); low.set(child, index); index++; stack.push(child); onStack.add(child);
          work.push([child, [...(graph.get(child) ?? [])], 0]);
        } else if (onStack.has(child)) low.set(node, Math.min(low.get(node), idx.get(child)));
        continue;
      }
      work.pop();
      if (work.length) { const parent = work[work.length - 1][0]; low.set(parent, Math.min(low.get(parent), low.get(node))); }
      if (low.get(node) === idx.get(node)) {
        const scc = [];
        let member;
        do { member = stack.pop(); onStack.delete(member); scc.push(member); } while (member !== node);
        if (scc.length > 1 || graph.get(node)?.has(node)) sccs.push(scc);
      }
    }
  }
  // One concrete loop per component (the shortest from its first file back to itself), for a readable message.
  return sccs.map((scc) => {
    const members = new Set(scc);
    const first = [...scc].sort(compareStrings)[0];
    const prev = new Map();
    const queue = [first];
    let loop = [first, first];
    search: while (queue.length) {
      const cur = queue.shift();
      for (const next of [...(graph.get(cur) ?? [])].filter((n) => members.has(n)).sort(compareStrings)) {
        if (next === first) {
          loop = [first];
          for (let at = cur; at !== first; at = prev.get(at)) loop.splice(1, 0, at);
          loop.push(first);
          break search;
        }
        if (!prev.has(next)) { prev.set(next, cur); queue.push(next); }
      }
    }
    return { members: [...scc].sort(compareStrings), loop };
  });
}

export function checkImports(root = REPO_ROOT, allowlist = WEB_RENDERER_ALLOWLIST) {
  const { files, edges } = buildGraph(root);
  return {
    files: files.length,
    edges: edges.length,
    violations: layerViolations(edges, allowlist),
    firstPaint: firstPaintViolations(edges),
    cycles: cycles(edges)
  };
}

export function formatResult(result) {
  const lines = [];
  for (const v of result.violations) lines.push(`${v.from}:${v.line}  ${v.rule}  (imports '${v.spec}'${v.to && v.to !== v.spec ? ` -> ${v.to}` : ''})`);
  for (const v of result.firstPaint ?? []) lines.push(`${v.from}:${v.line}  ${v.to} ${v.rule}  (from '${v.spec}')`);
  for (const c of result.cycles) lines.push(`runtime import cycle: ${c.loop.join(' -> ')}${c.members.length > c.loop.length - 1 ? ` (${c.members.length} files in the cycle)` : ''}`);
  if (lines.length) lines.push('Break a cycle by moving the shared piece into its own module or by making a type-only edge `import type`. The layer rules are in scripts/check-imports.mjs; the web allowlist is WEB_RENDERER_ALLOWLIST and the Electron shell list is MAIN_ELECTRON_IMPORTERS there (extend either only on purpose, in review). For a first-paint hit, reach the module from a `lazy` boundary instead — FIRST_PAINT_DEFERRED lists what must stay deferred.');
  return lines.join('\n');
}

function main() {
  const result = checkImports();
  if (result.violations.length || result.firstPaint.length || result.cycles.length) {
    console.error(formatResult(result));
    process.exitCode = 1;
    return;
  }
  console.log(`check-imports: ${result.files} files, ${result.edges} imports, no cycles, layers clean, first paint deferred.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
