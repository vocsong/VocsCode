/**
 * Escape-hatch budget (scripts/static-budget.mjs): production code may not add `as unknown as`,
 * non-null assertions, swallowing `.catch`, comment-only catches, or any `any`, `@ts-ignore`,
 * `@ts-expect-error`, `@ts-nocheck`, empty catch, stray `console.*`, or dead `eslint-disable`
 * comments beyond the global and per-file ceilings in scripts/static-budget.json.
 * The counter itself is pinned on small snippets first.
 */
import { describe, expect, it } from 'vitest';
import {
  buildFileCeilings,
  compare,
  comparePerFile,
  countText,
  measure,
  METRICS,
  readBudget,
  REPO_ROOT,
  report,
} from '../scripts/static-budget.mjs';

const count = (text: string, file = 'src/main/example.ts') => countText(file, text);

describe('escape-hatch counter', () => {
  it('counts double casts, non-null assertions and any', () => {
    const c = count([
      'const a = value as unknown as Foo;',
      'const b = (value as unknown) as Bar;',
      'const c = value as unknown;',
      'const d = map.get(key)!.name + list[0]!;',
      'let e: any; const f = g as any; type H = Record<string, any>;',
      'const ok = a !== b && !c;',
    ].join('\n'));
    expect(c.asUnknownAs).toBe(2);
    expect(c.nonNull).toBe(2);
    expect(c.any).toBe(3);
  });

  it('separates swallowing .catch handlers from ones that handle the error', () => {
    const c = count([
      'p.catch(() => undefined);',
      'p.catch(() => null);',
      'p.catch(() => false);',
      'p.catch(() => ({}));',
      'p.catch(() => []);',
      'p.catch(() => {});',
      'p.catch(function () {});',
      'p.catch(() => void 0);',
      'p.catch((e) => log(e));',
      'p.catch(() => fallback);',
      'p.catch(() => { report(); });',
    ].join('\n'));
    expect(c.swallowedCatch).toBe(8);
  });

  it('tells empty catch blocks from comment-only ones and ignores handled ones', () => {
    const c = count([
      'try { a(); } catch {}',
      'try { a(); } catch (e) { }',
      'try { a(); } catch { /* best effort */ }',
      'try { a(); } catch {\n  // gone already\n}',
      'try { a(); } catch (e) { log(e); }',
    ].join('\n'));
    expect(c.emptyCatch).toBe(2);
    expect(c.commentOnlyCatch).toBe(2);
  });

  it('counts directive and dead eslint-disable comments but not strings that mention them', () => {
    const c = count([
      '// @ts-ignore',
      '// @ts-nocheck',
      'const a = 1;',
      '/* @ts-expect-error broken */',
      '// eslint-disable-next-line react-hooks/exhaustive-deps',
      '/* eslint-disable no-console */',
      '// oxlint-disable-next-line typescript/no-floating-promises',
      "const s = '@ts-ignore @ts-expect-error @ts-nocheck eslint-disable eslint-disable-next-line';",
    ].join('\n'));
    expect(c.tsIgnore).toBe(1);
    expect(c.tsExpectError).toBe(1);
    expect(c.tsNocheck).toBe(1);
    expect(c.deadDisable).toBe(2);
  });

  it('counts a suppression after template substitution against the production ceiling', () => {
    const budget = readBudget();
    const file = 'src/main/example.ts';
    const measured = measure(REPO_ROOT, budget, () => [
      'const template = `${1}`;',
      '// @ts-expect-error deliberate mismatch',
      'const n: number = template;',
    ].join('\n'), [file]);
    expect(compare(budget, measured.totals).failures).toEqual([
      { metric: 'tsExpectError', count: 1, ceiling: 0 },
    ]);
  });

  it('does not count JSX text that looks like a suppression comment', () => {
    const c = count('const el = <div>// @ts-ignore</div>;', 'src/renderer/src/x.tsx');
    expect(c.tsIgnore).toBe(0);
  });

  it('uses TypeScript directive placement rules for line and block comments', () => {
    const c = count([
      '// This just mentions @ts-ignore',
      '/* This just mentions @ts-expect-error */',
      '/* @ts-ignore on an earlier line',
      ' * not a directive on the last line */',
      '/* explanation',
      ' * @ts-expect-error on the last line */',
      'const n: number = false;',
    ].join('\n'));
    expect({ tsIgnore: c.tsIgnore, tsExpectError: c.tsExpectError }).toEqual({ tsIgnore: 0, tsExpectError: 1 });
  });

  it('separates console.log from console.{warn,error,debug,info}, exempts loggerFiles, and parses TSX', () => {
    const c = count('console.log(1); console.warn(2); console.error(3); console.debug(4); console.info(5); logger.log(6); logger.warn(7);');
    expect(c.consoleLog).toBe(1);
    expect(c.consoleOther).toBe(4);
    expect(count('const el = <div>{value!}</div>;', 'src/renderer/src/x.tsx').nonNull).toBe(1);

    const files = {
      'src/main/log.ts': 'console.log(1); console.warn(2); console.error(3);',
      'src/main/other.ts': 'console.warn(1); console.info(2);',
    };
    const measured = measure(
      REPO_ROOT,
      { scope: ['src'], loggerFiles: ['src/main/log.ts'], ceilings: {} },
      (rel) => files[rel as keyof typeof files],
      Object.keys(files),
    );
    expect(measured.perFile['src/main/log.ts']?.consoleLog).toBe(0);
    expect(measured.perFile['src/main/log.ts']?.consoleOther).toBe(0);
    expect(measured.perFile['src/main/other.ts']?.consoleOther).toBe(2);
    expect(measured.totals.consoleOther).toBe(2);
  });

  it('fails only when a metric rises above its global ceiling', () => {
    const budget = { scope: ['src'], ceilings: Object.fromEntries(Object.keys(METRICS).map((k) => [k, 5])) };
    const totals = Object.fromEntries(Object.keys(METRICS).map((k) => [k, 5]));
    expect(compare(budget, totals).failures).toEqual([]);
    expect(compare(budget, { ...totals, nonNull: 4 })).toMatchObject({ failures: [], slack: [{ metric: 'nonNull', count: 4, ceiling: 5 }] });
    expect(compare(budget, { ...totals, nonNull: 6 }).failures).toEqual([{ metric: 'nonNull', count: 6, ceiling: 5 }]);
  });

  it('catches per-file ratchet regressions even when the repo total stays flat', () => {
    const budget = {
      scope: ['src'],
      ceilings: { ...Object.fromEntries(Object.keys(METRICS).map((k) => [k, 0])), nonNull: 3 },
      fileCeilings: {
        'src/a.ts': { nonNull: 2 },
        'src/b.ts': { nonNull: 1 },
      },
    };
    const perFile = {
      'src/a.ts': count('const x = a!;', 'src/a.ts'),
      'src/b.ts': count('const x = a! + b!;', 'src/b.ts'),
      'src/c.ts': count('const ok = 1;', 'src/c.ts'),
    };
    const totals = { ...Object.fromEntries(Object.keys(METRICS).map((k) => [k, 0])), nonNull: 3 };

    // Global total stays flat at 3/3, so compare() passes...
    expect(compare(budget, totals).failures).toEqual([]);
    // ...but comparePerFile() catches src/b.ts rising from 1 -> 2 and records slack in src/a.ts.
    const perFileResult = comparePerFile(budget, perFile);
    expect(perFileResult.failures).toEqual([{ file: 'src/b.ts', metric: 'nonNull', count: 2, ceiling: 1 }]);
    expect(perFileResult.slack).toEqual([{ file: 'src/a.ts', metric: 'nonNull', count: 1, ceiling: 2 }]);
    expect(report(REPO_ROOT, budget, { totals: perFile['src/a.ts'], perFile }, [], perFileResult.failures)).toContain('src/b.ts');

    // A file omitted from fileCeilings has an implicit ceiling of 0.
    const withNewFile = comparePerFile(budget, {
      'src/a.ts': count('const x = a!;', 'src/a.ts'),
      'src/b.ts': count('const x = b!;', 'src/b.ts'),
      'src/c.ts': count('const x = c!;', 'src/c.ts'),
    });
    expect(withNewFile.failures).toEqual([{ file: 'src/c.ts', metric: 'nonNull', count: 1, ceiling: 0 }]);

    // buildFileCeilings omits zeros and sorts file keys.
    expect(buildFileCeilings(perFile, budget.ceilings)).toEqual({
      'src/a.ts': { nonNull: 1 },
      'src/b.ts': { nonNull: 2 },
    });
  });
});

describe('static budget', () => {
  it('production code stays within every global and per-file ceiling in scripts/static-budget.json', () => {
    const budget = readBudget();
    for (const key of Object.keys(METRICS)) expect(typeof budget.ceilings[key], `ceiling for ${key}`).toBe('number');
    for (const key of ['any', 'tsIgnore', 'tsExpectError', 'tsNocheck', 'emptyCatch', 'consoleLog', 'consoleOther', 'deadDisable']) {
      expect(budget.ceilings[key], key).toBe(0);
    }
    expect(budget.fileCeilings && typeof budget.fileCeilings).toBe('object');
    const measured = measure(REPO_ROOT, budget);
    expect(Object.keys(measured.perFile).length).toBeGreaterThan(300);
    const { failures } = compare(budget, measured.totals);
    const { failures: fileFailures } = comparePerFile(budget, measured.perFile);
    const message = failures.length || fileFailures.length ? report(REPO_ROOT, budget, measured, failures, fileFailures) : '';
    expect({ failures, fileFailures }, message).toEqual({ failures: [], fileFailures: [] });
  });
});
