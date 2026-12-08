/**
 * Import-graph rules (scripts/check-imports.mjs): no runtime cycles; src/shared stays
 * self-contained and free of Node/Electron at runtime; the renderer and web never reach into main;
 * harness adapters never import electron and only the listed shell modules in src/main do; the web
 * dashboard reuses only allowlisted renderer modules. The checker is pinned on a throwaway tree before it judges the real one.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { buildGraph, checkImports, cycles, FIRST_PAINT_DEFERRED, firstPaintModules, firstPaintViolations, formatResult, importsOf, layerViolations, RENDERER_ENTRY } from '../scripts/check-imports.mjs';

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'vocs-imports-'));
  dirs.push(root);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  return root;
}

const rulesOf = (root: string, allowlist: string[] = []) => {
  const { edges } = buildGraph(root);
  return layerViolations(edges, allowlist).map((v) => `${v.from}: ${v.rule}`).sort();
};

describe('import parsing', () => {
  it('marks only whole-declaration type imports and import types as type-only', () => {
    const found = importsOf('src/a.ts', [
      "import type { A } from './a1';",
      "import { type B } from './b1';",
      "import { C, type D } from './c1';",
      "export type { E } from './e1';",
      "export { F } from './f1';",
      "import './side.css';",
      "const g = await import('./g1');",
      "type H = import('./h1').H;",
    ].join('\n'));
    expect(found.map((f: { spec: string; typeOnly: boolean }) => [f.spec, f.typeOnly])).toEqual([
      ['./a1', true], ['./b1', false], ['./c1', false], ['./e1', true], ['./f1', false], ['./side.css', false], ['./g1', false], ['./h1', true],
    ]);
  });
});

describe('import rules on a throwaway tree', () => {
  it('flags each layer rule and leaves allowed imports alone', () => {
    const root = tree({
      'src/main/index.ts': 'export const main = 1;\n',
      'src/main/harness/adapter.ts': "import { app } from 'electron';\nexport const a = app;\n",
      'src/main/harness/typed.ts': "import type { App } from 'electron';\nexport type T = App;\n",
      'src/main/window.ts': "import { app } from 'electron';\nexport const w = app;\n",
      'src/main/util/helper.ts': "import { shell } from 'electron';\nexport const h = shell;\n",
      'src/shared/ok.ts': "import type { Stats } from 'node:fs';\nimport { z } from 'zod';\nexport type S = Stats; export const zz = z;\n",
      'src/shared/bad-node.ts': "import { readFileSync } from 'node:fs';\nexport const r = readFileSync;\n",
      'src/shared/bad-builtin.ts': "import path from 'path';\nexport const p = path;\n",
      'src/shared/bad-main.ts': "import type { main } from '../main/index';\nexport type M = typeof main;\n",
      'src/renderer/src/ok.ts': "import { zz } from '../../shared/ok';\nexport const ok = zz;\n",
      'src/renderer/src/bad.ts': "import { main } from '../../main/index';\nexport const bad = main;\n",
      'src/renderer/src/allowed.ts': 'export const allowed = 1;\n',
      'src/web/page.ts': "import { allowed } from '../renderer/src/allowed';\nimport { ok } from '../renderer/src/ok';\nexport const page = allowed + String(ok);\n",
      'src/web/missing.ts': "import { gone } from './gone';\nexport const m = gone;\n",
      'src/renderer/src/styles.ts': "import './missing.css';\n",
    });
    expect(rulesOf(root, ['src/renderer/src/allowed.ts'])).toEqual([
      'src/main/harness/adapter.ts: harness adapters never import electron',
      'src/main/harness/typed.ts: harness adapters never import electron',
      'src/main/util/helper.ts: only the src/main Electron shell modules import electron',
      'src/renderer/src/bad.ts: src/renderer never imports src/main or src/preload',
      'src/renderer/src/styles.ts: import does not resolve',
      'src/shared/bad-builtin.ts: src/shared never loads node:*, a Node built-in or electron at runtime',
      'src/shared/bad-main.ts: src/shared imports only src/shared',
      'src/shared/bad-node.ts: src/shared never loads node:*, a Node built-in or electron at runtime',
      'src/web/missing.ts: import does not resolve',
      'src/web/page.ts: src/web imports only allowlisted src/renderer modules',
    ]);
  });

  it.each(['src/renderer/src', 'src/web'])('rejects runtime Node and Electron imports in %s', (dir) => {
    const file = `${dir}/page.ts`;
    const root = tree({
      [file]: [
        "import 'node:fs';",
        "export { resolve } from 'path';",
        "const electron = import('electron/renderer');",
        "import { type IpcRenderer } from 'electron';",
        "import type { Stats } from 'node:fs';",
        "export type { App } from 'electron';",
        "type Path = typeof import('path');",
        "import 'react';",
      ].join('\n'),
    });
    expect(checkImports(root).violations.map(({ from, line, spec }) => [from, line, spec])).toEqual([
      [file, 1, 'node:fs'],
      [file, 2, 'path'],
      [file, 3, 'electron/renderer'],
      [file, 4, 'electron'],
    ]);
  });

  it('flags parenthesized dynamic import literals but not computed specifiers', () => {
    const file = 'src/renderer/src/page.ts';
    const target = 'src/main/service.ts';
    const spec = '../../main/service';
    const root = tree({
      [target]: 'export const service = 1;',
      [file]: [
        `const quoted = import(('${spec}'));`,
        `const template = import(((\`${spec}\`)));`,
        `const concatenated = import(('../../main/' + 'service'));`,
        `const asserted = import(('${spec}' as string));`,
      ].join('\n'),
    });
    expect(checkImports(root).violations).toEqual([1, 2].map((line) => ({
      from: file, line, spec, to: target, rule: 'src/renderer never imports src/main or src/preload',
    })));
  });

  it('checks tsconfig aliases without confusing missing targets with packages', () => {
    const root = tree({
      'tsconfig.web.json': JSON.stringify({ compilerOptions: {
        moduleResolution: 'Bundler', baseUrl: '.', paths: {
          '@shared/*': ['src/shared/*'], '@owner/*/entry': ['src/main/*'], '@generated': ['src/shared/generated'],
        },
      } }),
      'src/shared/value.ts': 'export const value = 1;',
      'src/shared/notes.md': '# Notes',
      'src/main/service.ts': 'export const owner = 1;',
      'src/web/page.ts': [
        "import '@shared/value';",
        "import '@owner/service/entry';",
        "import '@shared/missing';",
        "import '@generated';",
        "import '@owner/other/config';",
        "import '@vendor/package';",
        "import '@shared/notes.md?raw';",
      ].join('\n'),
    });
    const result = checkImports(root);
    expect(result.violations).toEqual([
      { from: 'src/web/page.ts', line: 2, spec: '@owner/service/entry', to: 'src/main/service.ts', rule: 'src/web never imports src/main or src/preload' },
      { from: 'src/web/page.ts', line: 3, spec: '@shared/missing', to: undefined, rule: 'import does not resolve' },
      { from: 'src/web/page.ts', line: 4, spec: '@generated', to: undefined, rule: 'import does not resolve' },
    ]);
  });

  it('finds runtime cycles but not type-only ones', () => {
    const root = tree({
      'src/main/a.ts': "import { b } from './b';\nexport const a = () => b;\n",
      'src/main/b.ts': "import { c } from './c';\nexport const b = () => c;\n",
      'src/main/c.ts': "import { a } from './a';\nexport const c = () => a;\n",
      'src/main/self.ts': "import { self } from './self';\nexport const s = () => self;\nexport const self = 1;\n",
      'src/main/t1.ts': "import type { T2 } from './t2';\nexport type T1 = T2 | 1;\n",
      'src/main/t2.ts': "import type { T1 } from './t1';\nexport type T2 = T1 | 2;\n",
      'src/main/inline1.ts': "import { type I2 } from './inline2';\nexport type I1 = I2;\n",
      'src/main/inline2.ts': "import { type I1 } from './inline1';\nexport type I2 = I1;\n",
    });
    const found = cycles(buildGraph(root).edges);
    expect(found.map((c: { members: string[] }) => c.members)).toEqual(expect.arrayContaining([
      ['src/main/a.ts', 'src/main/b.ts', 'src/main/c.ts'],
      ['src/main/self.ts'],
      ['src/main/inline1.ts', 'src/main/inline2.ts'],
    ]));
    expect(found).toHaveLength(3);
    expect(found.find((c: { members: string[] }) => c.members.length === 3)?.loop).toEqual(['src/main/a.ts', 'src/main/b.ts', 'src/main/c.ts', 'src/main/a.ts']);
  });
});

describe('renderer first paint', () => {
  it('follows static value imports and stops at type-only and dynamic edges', () => {
    const root = tree({
      'src/renderer/src/main.tsx': [
        "import { shell } from './shell';",
        "import type { Types } from './types';",
        "const heavy = import('./heavy');",
        'export const app = [shell, heavy];',
      ].join('\n'),
      'src/renderer/src/shell.ts': "import { deeper } from './deeper';\nexport const shell = deeper;",
      'src/renderer/src/deeper.ts': 'export const deeper = 1;',
      'src/renderer/src/types.ts': 'export type Types = 1;',
      'src/renderer/src/heavy.ts': "import { leaf } from './leaf';\nexport const heavy = leaf;",
      'src/renderer/src/leaf.ts': 'export const leaf = 1;',
    });
    const eager = firstPaintModules(buildGraph(root).edges);
    expect([...eager.keys()].sort((a, b) => a.localeCompare(b))).toEqual([
      'src/renderer/src/deeper.ts',
      'src/renderer/src/shell.ts',
    ]);
  });

  it('flags a deferred module reached statically and names the import to change', () => {
    const root = tree({
      'src/renderer/src/main.tsx': "import { view } from './view';\nexport const app = view;",
      'src/renderer/src/view.tsx': "import { panel } from './terminal/host';\nexport const view = panel;",
      'src/renderer/src/terminal/host.ts': 'export const panel = 1;',
    });
    const { edges } = buildGraph(root);
    expect(firstPaintViolations(edges, RENDERER_ENTRY, ['src/renderer/src/terminal/host.ts'])).toEqual([
      { rule: 'loads on first paint; reach it lazily instead', from: 'src/renderer/src/view.tsx', line: 1, spec: './terminal/host', to: 'src/renderer/src/terminal/host.ts' },
    ]);
    // The same module behind a dynamic edge is exactly what the rule asks for.
    const lazy = tree({
      'src/renderer/src/main.tsx': "const view = import('./view');\nexport const app = view;",
      'src/renderer/src/view.tsx': "import { panel } from './terminal/host';\nexport const view = panel;",
      'src/renderer/src/terminal/host.ts': 'export const panel = 1;',
    });
    expect(firstPaintViolations(buildGraph(lazy).edges, RENDERER_ENTRY, ['src/renderer/src/terminal/host.ts'])).toEqual([]);
  });

  it('keeps the listed deferred modules off the renderer entry', () => {
    const result = checkImports();
    expect(result.firstPaint, formatResult(result)).toEqual([]);
    // The rule is only meaningful if the entry actually resolves and reaches the chat shell.
    const eager = firstPaintModules(buildGraph().edges);
    expect(eager.has('src/renderer/src/App.tsx')).toBe(true);
    expect(FIRST_PAINT_DEFERRED.length).toBeGreaterThan(10);
  });
});

describe('import graph', () => {
  it('matches cyclic SCCs and reports stable loop witnesses for every three-node graph', () => {
    const nodes = ['a.ts', 'b.ts', 'c.ts'];
    const possible = nodes.flatMap((from) => nodes.map((to) => ({
      from, to, spec: `./${to}`, line: 1, typeOnly: false, external: false, unresolved: false,
    })));
    const ordered = (edges: typeof possible) => cycles(edges).sort((a, b) =>
      a.members.join(',').localeCompare(b.members.join(',')));

    for (let mask = 0; mask < 2 ** possible.length; mask++) {
      const edges = possible.filter((_, bit) => mask & (1 << bit));
      const graph = `graph mask ${mask}`;
      // Compute positive-length reachability by repeated edge scans, independently of Tarjan.
      const reachable = new Map(nodes.map((start) => {
        const reached = new Set<string>();
        let size: number;
        do {
          size = reached.size;
          for (const { from, to } of edges) {
            if (from === start || reached.has(from)) reached.add(to);
          }
        } while (reached.size !== size);
        return [start, reached] as const;
      }));
      const expected = nodes.flatMap((start) => {
        const reached = reachable.get(start);
        if (!reached?.has(start)) return [];
        const members = nodes.filter((node) => reached.has(node) && reachable.get(node)?.has(start));
        return members[0] === start ? [members] : [];
      });

      const found = ordered(edges);
      expect(found.map(({ members }) => members), graph).toEqual(expected);
      for (const { members, loop } of found) {
        expect(loop.length, graph).toBeGreaterThan(1);
        expect(loop.at(-1), graph).toBe(loop[0]);
        expect(loop.every((node) => members.includes(node)), graph).toBe(true);
        expect(loop.slice(1).every((to, i) => edges.some((edge) => edge.from === loop[i] && edge.to === to)), graph).toBe(true);
      }
      // Compare witnesses by component, not by Tarjan's component discovery order.
      expect(ordered([...edges].reverse()), graph).toEqual(found);
    }
  });

  it('the app has no runtime import cycles and keeps its layers', () => {
    const result = checkImports();
    expect(result.files).toBeGreaterThan(300);
    expect(result.violations.length + result.cycles.length, formatResult(result)).toBe(0);
  });
});
