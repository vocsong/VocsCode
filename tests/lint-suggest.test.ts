/**
 * Unit tests for scripts/lint-suggest.mjs: local ratchet debt, determinism smells,
 * React array-index keys, renderer deep relative imports, budget slack hints, and CLI flags.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyzeText,
  formatReport,
  loadStrictIndexCounts,
  REPO_ROOT,
  suggestFiles,
} from '../scripts/lint-suggest.mjs';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'vocs-lint-suggest-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('lint-suggest analyzeText', () => {
  it('surfaces local static-budget ratchet debt and strict-index debt on production files only', () => {
    const code = [
      'const a = x as unknown as Foo;',
      'const b = map.get(k)!;',
      'p.catch(() => undefined);',
      'try { run(); } catch { /* ignore */ }',
    ].join('\n');

    const prod = analyzeText('src/main/example.ts', code, { strictIndexCount: 3 });
    expect(prod.map((s) => s.rule)).toEqual([
      'ratchet-asUnknownAs',
      'ratchet-nonNull',
      'ratchet-swallowedCatch',
      'ratchet-commentOnlyCatch',
      'strict-index-debt',
    ]);
    expect(prod.find((s) => s.rule === 'strict-index-debt')?.message).toContain('3 strict-index baseline entries');

    const relay = analyzeText('relay/src/example.ts', 'const b = map.get(k)!;');
    expect(relay.map((s) => s.rule)).toEqual(['ratchet-nonNull']);

    // Test files do not emit ratchet debt.
    expect(analyzeText('tests/example.test.ts', code, { strictIndexCount: 3 })).toEqual([]);
    expect(analyzeText('src/main/example.test.ts', code, { strictIndexCount: 3 })).toEqual([]);
  });

  it('flags bare .sort() and .toSorted() without comparator, ignoring explicit comparators', () => {
    const code = [
      'const a = items.sort();',
      'const b = items.toSorted();',
      'const c = items.sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));',
      'const d = items.toSorted((x, y) => x - y);',
    ].join('\n');

    const found = analyzeText('src/main/order.ts', code);
    expect(found).toHaveLength(2);
    expect(found.map((s) => ({ rule: s.rule, line: s.line }))).toEqual([
      { rule: 'bare-sort', line: 1 },
      { rule: 'bare-sort', line: 2 },
    ]);
  });

  it('flags unpinned locale calls and accepts pinned locales', () => {
    const bad = [
      'const c1 = a.localeCompare(b);',
      'const c2 = a.localeCompare(b, undefined);',
      'const s1 = n.toLocaleString();',
      'const s2 = d.toLocaleDateString();',
      'const s3 = d.toLocaleTimeString(undefined);',
      'const f1 = new Intl.DateTimeFormat();',
      'const f2 = new Intl.NumberFormat(undefined, { style: "currency" });',
    ].join('\n');
    const found = analyzeText('src/main/format.ts', bad);
    expect(found.map((s) => ({ rule: s.rule, line: s.line }))).toEqual([
      { rule: 'unpinned-locale', line: 1 },
      { rule: 'unpinned-locale', line: 2 },
      { rule: 'unpinned-locale', line: 3 },
      { rule: 'unpinned-locale', line: 4 },
      { rule: 'unpinned-locale', line: 5 },
      { rule: 'unpinned-locale', line: 6 },
      { rule: 'unpinned-locale', line: 7 },
    ]);

    const good = [
      "const c = a.localeCompare(b, 'en-US');",
      "const s1 = n.toLocaleString('en-US');",
      "const s2 = d.toLocaleDateString('en-US', { month: 'short' });",
      "const s3 = d.toLocaleTimeString('en-US');",
      "const f1 = new Intl.DateTimeFormat('en-US');",
      "const f2 = new Intl.NumberFormat('en-US');",
    ].join('\n');
    expect(analyzeText('src/main/format.ts', good)).toEqual([]);
  });

  it('flags Date.now(), new Date(), and Math.random() only inside src/shared/**', () => {
    const code = [
      'const t = Date.now();',
      'const d = new Date();',
      'const fixed = new Date(1700000000000);',
      'const r = Math.random();',
    ].join('\n');

    const shared = analyzeText('src/shared/calc.ts', code);
    expect(shared.map((s) => ({ rule: s.rule, line: s.line }))).toEqual([
      { rule: 'shared-nondeterminism', line: 1 },
      { rule: 'shared-nondeterminism', line: 2 },
      { rule: 'shared-nondeterminism', line: 4 },
    ]);

    // Allowed outside src/shared
    expect(analyzeText('src/main/calc.ts', code)).toEqual([]);
  });

  it('flags unsorted Object.keys/entries only when JSON.stringify or createHash is present', () => {
    const withSerialize = [
      'const ks = Object.keys(obj);',
      'const es = Object.entries(obj);',
      'const sorted1 = Object.keys(obj).sort((a, b) => (a < b ? -1 : 1));',
      'const sorted2 = Object.entries(obj).filter(Boolean).toSorted((a, b) => (a[0] < b[0] ? -1 : 1));',
      'const sorted3 = [...Object.keys(obj)].sort((a, b) => (a < b ? -1 : 1));',
      'const len = Object.keys(obj).length;',
      'export const out = JSON.stringify({ ks, es, sorted1, sorted2, sorted3, len });',
    ].join('\n');

    const found = analyzeText('src/main/snapshot.ts', withSerialize);
    expect(found.map((s) => ({ rule: s.rule, line: s.line }))).toEqual([
      { rule: 'unsorted-object-keys', line: 1 },
      { rule: 'unsorted-object-keys', line: 2 },
    ]);

    const withHash = [
      'import { createHash } from "node:crypto";',
      'const pairs = Object.entries(data);',
      'export const h = createHash("sha256").update(String(pairs)).digest("hex");',
    ].join('\n');
    expect(analyzeText('src/main/hash.ts', withHash).map((s) => s.rule)).toEqual(['unsorted-object-keys']);

    // No JSON.stringify or createHash -> no warning
    const withoutSerialize = 'export const keys = Object.keys(obj); export const entries = Object.entries(obj);';
    expect(analyzeText('src/main/plain.ts', withoutSerialize)).toEqual([]);
  });

  it('flags JSX array-index keys in React files and ignores stable keys', () => {
    const code = [
      'export function List({ items }: { items: { id: string }[] }) {',
      '  return (',
      '    <ul>',
      '      {items.map((item, i) => <li key={i}>{item.id}</li>)}',
      '      {items.map((item, idx) => <li key={idx}>{item.id}</li>)}',
      '      {items.map((item, index) => <li key={index}>{item.id}</li>)}',
      '      {items.map((item) => <li key={item.id}>{item.id}</li>)}',
      '      {items.map((item, i) => <li key={`${item.id}-${i}`}>{item.id}</li>)}',
      '    </ul>',
      '  );',
      '}',
    ].join('\n');

    const found = analyzeText('src/renderer/src/components/List.tsx', code);
    expect(found.map((s) => ({ rule: s.rule, line: s.line }))).toEqual([
      { rule: 'array-index-key', line: 4 },
      { rule: 'array-index-key', line: 5 },
      { rule: 'array-index-key', line: 6 },
    ]);

    expect(analyzeText('tests/List.test.tsx', code)).toEqual([]);
  });

  it('flags deep relative imports into shared/ from src/renderer/** and suggests @shared/*', () => {
    const code = [
      "import { Foo } from '../../../shared/types';",
      "export { bar } from '../../../../shared/analytics/model';",
      "import { ok } from '@shared/types';",
      "import { local } from '../../utils';",
      "import { deepLocal } from '../../../utils';",
    ].join('\n');

    const found = analyzeText('src/renderer/src/components/analytics/Panel.tsx', code);
    expect(found).toHaveLength(2);
    expect(found[0]).toMatchObject({
      category: 'imports',
      rule: 'deep-relative-import',
      line: 1,
    });
    expect(found[0]?.hint).toContain('@shared/types');
    expect(found[1]).toMatchObject({
      category: 'imports',
      rule: 'deep-relative-import',
      line: 2,
    });
    expect(found[1]?.hint).toContain('@shared/analytics/model');

    // Non-renderer files are not flagged for renderer alias
    expect(analyzeText('src/main/sub/a/b/c.ts', "import { Foo } from '../../../shared/types';")).toEqual([]);
  });
});

describe('lint-suggest suggestFiles, budget slack, and CLI', () => {
  it('loads strict-index baseline counts from the real repo', () => {
    const counts = loadStrictIndexCounts(REPO_ROOT);
    expect(Object.keys(counts).length).toBeGreaterThan(0);
    for (const [file, count] of Object.entries(counts)) {
      expect(file.includes('\\')).toBe(false);
      expect(count).toBeGreaterThan(0);
    }
  });

  it('emits budget-slack promotion hint when a touched file drops below its ceiling', () => {
    const root = makeTempDir();
    mkdirSync(path.join(root, 'scripts'), { recursive: true });
    mkdirSync(path.join(root, 'src', 'main'), { recursive: true });
    writeFileSync(
      path.join(root, 'scripts', 'static-budget.json'),
      JSON.stringify({
        scope: ['src'],
        ceilings: {
          asUnknownAs: 0,
          nonNull: 2,
          swallowedCatch: 0,
          commentOnlyCatch: 0,
          emptyCatch: 0,
          any: 0,
          tsIgnore: 0,
          tsExpectError: 0,
          tsNocheck: 0,
          consoleLog: 0,
          consoleOther: 0,
          deadDisable: 0,
        },
        fileCeilings: {
          'src/main/a.ts': { nonNull: 2 },
        },
      }),
    );
    writeFileSync(
      path.join(root, 'scripts', 'strict-index-baseline.json'),
      JSON.stringify({
        projects: {
          'tsconfig.node.json': {
            'src/main/a.ts|TS2532|return arr[0].id;': 2,
          },
        },
      }),
    );
    // File reduced its nonNull count from 2 -> 0
    writeFileSync(path.join(root, 'src', 'main', 'a.ts'), 'export const ok = 1;\n');

    const result = suggestFiles(root, ['src/main/a.ts'], { checkBudgetSlack: true });
    expect(result.suggestions.map((s) => s.rule)).toEqual(['strict-index-debt', 'budget-slack']);
    const budgetHint = result.suggestions.find((s) => s.rule === 'budget-slack');
    expect(budgetHint?.hint).toBe('Run node scripts/static-budget.mjs --update to tighten ceilings');

    const formatted = formatReport(result);
    expect(formatted).toContain('src/main/a.ts');
    expect(formatted).toContain('Run node scripts/static-budget.mjs --update to tighten ceilings');

    // Clean report formatting
    expect(formatReport({ files: ['src/main/clean.ts'], suggestions: [] })).toBe(
      'lint-suggest: 0 suggestions across 1 file.',
    );
  });

  it('supports --json, --quiet, advisory exit 0, and --strict exit 1 via CLI', () => {
    const cleanFile = path.join(REPO_ROOT, 'tests', 'lint-suggest.test.ts');
    // Test file has 0 suggestions -> --quiet prints nothing
    const quietOut = execFileSync(process.execPath, ['scripts/lint-suggest.mjs', '--quiet', cleanFile], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(quietOut).toBe('');

    // Create a file under a temp dir? CLI resolves relative to REPO_ROOT, so test JSON on a known repo file.
    const jsonOut = execFileSync(process.execPath, ['scripts/lint-suggest.mjs', '--json', 'src/main/log.ts'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(jsonOut) as { files: string[]; suggestions: unknown[] };
    expect(parsed.files).toEqual(['src/main/log.ts']);
    expect(Array.isArray(parsed.suggestions)).toBe(true);

    // Find a file that definitely has suggestions (relay/src/account.ts has nonNull: 2 in static-budget.json).
    // Advisory mode exits 0 even with suggestions:
    const advisoryOut = execFileSync(process.execPath, ['scripts/lint-suggest.mjs', '--json', 'relay/src/account.ts'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    const advisoryParsed = JSON.parse(advisoryOut) as { files: string[]; suggestions: { rule: string }[] };
    expect(advisoryParsed.suggestions.some((s) => s.rule === 'ratchet-nonNull')).toBe(true);

    // --strict exits 1 when suggestions exist:
    let strictStatus = 0;
    try {
      execFileSync(process.execPath, ['scripts/lint-suggest.mjs', '--strict', 'relay/src/account.ts'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      strictStatus = (error as { status?: number }).status ?? 0;
    }
    expect(strictStatus).toBe(1);
  });
});

describe('file selection', () => {
  it('keeps ..name files and drops paths that leave the root', () => {
    const root = path.resolve(os.tmpdir(), 'vocs-lint-root');
    const read: string[] = [];
    const result = suggestFiles(root, ['..foo/a.ts', '..foo/../../outside.ts', String.raw`..foo\..\..\back.ts`, '../x.ts', path.resolve(root, '..', 'y.ts'), './/src/main/git/working-tree.ts'], {
      strictIndexCounts: {}, readText: (rel: string) => { read.push(rel); return ''; },
    });
    expect(result.files).toEqual(['..foo/a.ts', 'src/main/git/working-tree.ts']);
    expect(read).toEqual(['..foo/a.ts', 'src/main/git/working-tree.ts']);
  });

  it.runIf(process.platform !== 'win32')('preserves a literal backslash in a POSIX checkout root', () => {
    const root = '/tmp/vocs\\checkout';
    const read: string[] = [];
    const result = suggestFiles(root, [`${root}/src/a.ts`], {
      strictIndexCounts: {}, readText: (rel: string) => { read.push(rel); return ''; },
    });
    expect(result.files).toEqual(['src/a.ts']);
    expect(read).toEqual(['src/a.ts']);
  });
});
