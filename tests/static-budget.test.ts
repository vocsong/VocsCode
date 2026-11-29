/**
 * Escape-hatch budget (scripts/static-budget.mjs): production code may not add `as unknown as`,
 * non-null assertions, swallowing `.catch`, comment-only catches, or any `any`, `@ts-ignore`,
 * `@ts-expect-error`, empty catch or stray `console.log` beyond the ceilings in
 * scripts/static-budget.json. The counter itself is pinned on small snippets first.
 */
import { describe, expect, it } from 'vitest';
import { compare, countText, measure, METRICS, readBudget, REPO_ROOT, report } from '../scripts/static-budget.mjs';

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

  it('counts directive comments but not strings that mention them', () => {
    const c = count([
      '// @ts-ignore',
      'const a = 1;',
      '/* @ts-expect-error broken */',
      "const s = '@ts-ignore @ts-expect-error';",
    ].join('\n'));
    expect(c.tsIgnore).toBe(1);
    expect(c.tsExpectError).toBe(1);
  });

  it('counts console.log only, and parses TSX', () => {
    expect(count('console.log(1); console.warn(2); logger.log(3);').consoleLog).toBe(1);
    expect(count('const el = <div>{value!}</div>;', 'src/renderer/src/x.tsx').nonNull).toBe(1);
  });

  it('fails only when a metric rises above its ceiling', () => {
    const budget = { scope: ['src'], ceilings: Object.fromEntries(Object.keys(METRICS).map((k) => [k, 5])) };
    const totals = Object.fromEntries(Object.keys(METRICS).map((k) => [k, 5]));
    expect(compare(budget, totals).failures).toEqual([]);
    expect(compare(budget, { ...totals, nonNull: 4 })).toMatchObject({ failures: [], slack: [{ metric: 'nonNull', count: 4, ceiling: 5 }] });
    expect(compare(budget, { ...totals, nonNull: 6 }).failures).toEqual([{ metric: 'nonNull', count: 6, ceiling: 5 }]);
  });
});

describe('static budget', () => {
  it('production code stays within every ceiling in scripts/static-budget.json', () => {
    const budget = readBudget();
    for (const key of Object.keys(METRICS)) expect(typeof budget.ceilings[key], `ceiling for ${key}`).toBe('number');
    for (const key of ['any', 'tsIgnore', 'tsExpectError', 'emptyCatch', 'consoleLog']) expect(budget.ceilings[key], key).toBe(0);
    const measured = measure(REPO_ROOT, budget);
    expect(Object.keys(measured.perFile).length).toBeGreaterThan(300);
    const { failures } = compare(budget, measured.totals);
    expect(failures, failures.length ? report(REPO_ROOT, budget, measured, failures) : '').toEqual([]);
  });
});
