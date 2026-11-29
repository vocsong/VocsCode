/** The static scan behind the conditional-registration ban, the Windows job list and the skip check. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { expectedSkip, scanTestSource, skippableGates } from '../scripts/test-platform-gates.mjs';

const conditional = (source: string) => scanTestSource(source).conditional.map((hit) => hit.line);
const kinds = (source: string) => scanTestSource(source).gates.map((gate) => gate.kind);

describe('conditional registration', () => {
  it.each([
    ['an if at top level', "if (process.platform === 'win32') it('x', () => {});"],
    ['an if block inside describe', "describe('d', () => {\n  if (isWin) {\n    it('x', () => {});\n  }\n});"],
    ['an else branch', "if (a) {} else describe('d', () => {});"],
    ['an env-gated if', "if (process.env.X) test.each([1])('x %s', () => {});"],
    ['a && registration', "describe('d', () => { isWin && it('x', () => {}); });"],
    ['a ternary registration', "cond ? it('x', () => {}) : undefined;"],
    ['a gated chain', "if (isWin) it.skipIf(false)('x', () => {});"],
  ])('flags %s', (_, source) => {
    expect(conditional(source)).toHaveLength(1);
  });

  it.each([
    ['runIf', "it.runIf(process.platform === 'win32')('x', () => {});"],
    ['an if inside a test body', "it('x', () => { if (isWin) expect(1).toBe(1); });"],
    ['an if around expectations inside describe', "describe('d', () => { if (isWin) setup(); it('x', () => {}); });"],
    ['a ternary choosing the API', "(isWin ? it : it.skip)('x', () => {});"],
    ['a marked exception', "describe('d', () => {\n  // conditional-registration: E2E guard rejects skips\n  if (isWin) it('x', () => {});\n});"],
  ])('allows %s', (_, source) => {
    expect(conditional(source)).toEqual([]);
  });

  it('needs a reason after the marker', () => {
    expect(conditional("// conditional-registration:\nif (isWin) it('x', () => {});")).toHaveLength(1);
  });
});

describe('platform gates', () => {
  const alias = "const isWin = process.platform === 'win32';\n";

  it.each([
    ["it.runIf(process.platform === 'win32')", 'windows'],
    ["it.skipIf(process.platform !== 'win32')", 'windows'],
    ['describe.runIf(isWin)', 'windows'],
    ['test.skipIf(!isWin)', 'windows'],
    ["it.runIf(process.platform !== 'win32')", 'posix'],
    ["describe.skipIf(process.platform === \"win32\")", 'posix'],
    ['it.skipIf(isWin)', 'posix'],
    ["it.runIf(process.env.VOCS_CODE_PI_INTEGRATION === '1')", 'other'],
    ["it.runIf(process.platform === 'darwin')", 'unclassified'],
    ["it.runIf(process.platform === 'win32' && fast)", 'unclassified'],
  ])('classifies %s as %s', (gate, kind) => {
    expect(kinds(`${alias}${gate}('x', () => {});`)).toEqual([kind]);
  });

  it('trusts an isWin alias only when the file defines it from process.platform', () => {
    expect(kinds("it.runIf(isWin)('x', () => {});")).toEqual(['unclassified']);
  });

  it('finds gates chained with each, including inside describe bodies', () => {
    const scan = scanTestSource(`describe('d', () => {\n  it.runIf(process.platform === 'win32').each([0, 7])('exit %s', () => {});\n});`);
    expect(scan.gates).toHaveLength(1);
    expect(scan.gates[0]).toMatchObject({ kind: 'windows', line: 2 });
    expect(scan.gates[0].title.test('exit 7')).toBe(true);
    expect(scan.gates[0].title.test('other')).toBe(false);
  });

  it('turns template titles into patterns', () => {
    const [gate] = scanTestSource("it.runIf(want(h))(`${h} answers (a prompt)`, () => {});").gates;
    expect(gate.title.test('codex answers (a prompt)')).toBe(true);
    expect(gate.title.test('codex answers a prompt')).toBe(false);
  });

  it('lets each platform skip only the other platform\'s cases and opt-in cases', () => {
    const { gates } = scanTestSource(`${alias}it.runIf(isWin)('w', () => {});\nit.skipIf(isWin)('p', () => {});\nit.runIf(process.env.X)('o', () => {});`);
    expect(skippableGates(gates, 'linux').map((gate) => gate.kind)).toEqual(['windows', 'other']);
    expect(skippableGates(gates, 'win32').map((gate) => gate.kind)).toEqual(['posix', 'other']);
  });
});

describe('expected skips', () => {
  it('matches a skipped case to a gate in its own file by title or describe title', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'vocs-gates-'));
    try {
      mkdirSync(path.join(root, 'tests'));
      writeFileSync(path.join(root, 'tests/a.test.ts'), "describe.runIf(process.platform === 'win32')('Windows reader', () => { it('reads', () => {}); });\nit('plain', () => {});\n");
      writeFileSync(path.join(root, 'tests/b.test.ts'), "it('reads', () => {});\n");
      const linux = expectedSkip(root, 'linux');
      const a = path.join(root, 'tests/a.test.ts');
      expect(linux({ file: a, title: 'reads', ancestorTitles: ['Windows reader'] })).toBe(true);
      expect(linux({ file: a, title: 'plain', ancestorTitles: [] })).toBe(false);
      // The same title in another file, which declares no gate, is not covered.
      expect(linux({ file: path.join(root, 'tests/b.test.ts'), title: 'reads', ancestorTitles: ['Windows reader'] })).toBe(false);
      // On Windows a Windows-gated case must run, so its skip is not expected.
      expect(expectedSkip(root, 'win32')({ file: a, title: 'reads', ancestorTitles: ['Windows reader'] })).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
