/**
 * Unused code ratchet (scripts/unused-code.mjs, run by `npm run lint`): the list ignores where a
 * finding lives, only a new one fails, and `--update` only ever shrinks the list. knip itself runs
 * here on a small project; the run over this repository is the one in the lint step.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compare, measure, parseReport, readBaseline, report, shrink, toBaseline, type Finding } from '../scripts/unused-code.mjs';

const finding = (kind: string, name: string, file: string, line?: number): Finding => ({ kind, name, file, line });

describe('unused code list', () => {
  it('reads names, members, double names and files out of a knip report', () => {
    const findings = parseReport({ issues: [
      { file: 'src/a.ts', files: [], exports: [{ name: 'gone', line: 3 }], enumMembers: [{ namespace: 'Mode', name: 'Off', line: 9 }] },
      { file: 'src/b.ts', duplicates: [[{ name: 'two', line: 5 }, { name: 'one', line: 4 }]] },
      { file: 'src/deep/old.ts', files: [{ name: 'src/deep/old.ts' }] },
    ] });
    expect(toBaseline(findings)).toEqual({ duplicates: ['one = two'], enumMembers: ['Mode.Off'], exports: ['gone'], files: ['old.ts'] });
    expect(findings).toContainEqual({ kind: 'exports', name: 'gone', file: 'src/a.ts', line: 3 });
  });

  it('survives a move to another file, and fails on a second unused export of the same name', () => {
    const baseline = toBaseline([finding('exports', 'foo', 'src/a.ts'), finding('files', 'old.ts', 'src/old.ts')]);
    const moved = [finding('exports', 'foo', 'src/b.ts', 7), finding('files', 'old.ts', 'src/deep/old.ts')];
    expect(compare(baseline, moved)).toEqual({ added: [], fixed: [] });

    const twice = [...moved, finding('exports', 'foo', 'src/c.ts', 2)];
    const { added } = compare(baseline, twice);
    expect(added).toEqual([{ kind: 'exports', name: 'foo', count: 1 }]);
    const text = report(added, twice);
    expect(text).toContain('src/b.ts:7  foo');
    expect(text).toContain('src/c.ts:2  foo');
    expect(text).toContain('(1 more than scripts/unused-code.json allows)');
  });

  it('drops fixed names and never adds a new one', () => {
    const baseline = { exports: ['bar', 'foo', 'foo'], files: ['old.ts'] };
    const { added, fixed } = compare(baseline, [finding('exports', 'foo', 'src/a.ts'), finding('types', 'New', 'src/a.ts')]);
    expect(added).toEqual([{ kind: 'types', name: 'New', count: 1 }]);
    expect(shrink(baseline, fixed)).toEqual({ exports: ['foo'] });
  });

  it('keeps scripts/unused-code.json sorted, so two branches that edit it rarely collide', () => {
    const baseline = readBaseline();
    const findings = Object.entries(baseline).flatMap(([kind, names]) => names.map((name) => finding(kind, name, name)));
    expect(JSON.stringify(baseline)).toBe(JSON.stringify(toBaseline(findings)));
  });
});

describe('knip', () => {
  it('finds a new unused export, type, file and dependency, and nothing once they are gone', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'vocs-unused-code-'));
    const write = (rel: string, text: string) => {
      mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      writeFileSync(path.join(root, rel), text);
    };
    try {
      write('package.json', '{ "name": "fixture", "type": "module" }');
      write('knip.jsonc', '{ "entry": ["src/main.ts"], "project": ["src/**/*.ts"], "ignoreExportsUsedInFile": true }');
      write('src/main.ts', "import { used } from './lib';\nused();\n");
      write('src/lib.ts', 'export const inner = 1;\nexport const used = () => inner;\n');
      expect(measure(root)).toEqual([]);

      write('package.json', '{ "name": "fixture", "type": "module", "dependencies": { "left-over": "1.0.0" } }');
      write('src/lib.ts', 'export const inner = 1;\nexport const used = () => inner;\nexport const planted = 2;\nexport type Planted = string;\n');
      write('src/orphan.ts', 'export {};\n');
      const findings = measure(root);
      expect(toBaseline(findings)).toEqual({
        dependencies: ['left-over'], exports: ['planted'], files: ['orphan.ts'], types: ['Planted'],
      });
      expect(findings).toContainEqual({ kind: 'exports', name: 'planted', file: 'src/lib.ts', line: 3 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('stops with an error instead of passing when knip cannot run', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'vocs-unused-code-'));
    try {
      writeFileSync(path.join(root, 'package.json'), '{ "name": "fixture" }');
      writeFileSync(path.join(root, 'knip.jsonc'), '{ "entry": 5 }');
      expect(() => measure(root)).toThrow('knip failed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
