/** E07, E06: what a reviewer's report has to be before it counts. */
import { describe, expect, it } from 'vitest';
import { correctionText, readReport, safeTestFile } from '../src/main/review/report';

const known = new Set(['src/a.ts', 'src/gone.ts']);
const beside = new Set(['input/diff.patch', 'input/brief.md']);
const finding = { id: 'F1', classification: 'defect', impact: 'Two runs', location: 'src/a.ts:12', expected: 'one', observed: 'two', path: ['start twice'], test: { file: 'tests/a.test.ts', name: 'runs once', body: 'it("runs once", () => { expect(run()).toBe(1); });', failsWith: 'expected 2 to be 1' } };
const base = { schemaVersion: 1, axis: 'standards', outcome: 'changes_requested', findings: [finding], inspected: ['src/a.ts'], limitations: [] };
const say = (report: object | string, before = 'Here is what I found.\n') => `${before}\`\`\`json\n${typeof report === 'string' ? report : JSON.stringify(report, null, 2)}\n\`\`\``;
const read = (text: string) => readReport(text, 'standards', known, beside);

describe('a report', () => {
  it('is read from the last message, with paths as the project names them', () => {
    expect(read(say({ ...base, inspected: ['source/src/a.ts', './src/a.ts', 'input/diff.patch'], findings: [{ ...finding, location: 'source\\src\\a.ts:12' }] }))).toEqual({ report: {
      status: 'changes', findings: [{ ref: 'F1', classification: 'defect', impact: 'Two runs', location: 'src/a.ts:12', expected: 'one', observed: 'two', path: ['start twice'], test: finding.test, actionable: true }], inspected: ['src/a.ts', 'input/diff.patch'], limitations: []
    } });
  });
  it('may hold code fences in a test', () => {
    const body = 'const doc = "```json\\n{}\\n```";\nexpect(doc).toBe(1);';
    expect(read(say({ ...base, findings: [{ ...finding, test: { ...finding.test, body } }] }))).toMatchObject({ report: { findings: [{ test: { body } }] } });
  });
  it('loses secrets before it is kept', () => {
    const token = `ghp_${'a1B2'.repeat(9)}`;
    expect(JSON.stringify(read(say({ ...base, findings: [{ ...finding, observed: `It logs token=${token}` }] })))).not.toContain(token);
  });

  it.each([
    ['nothing', '', 'no JSON block'], ['words only', 'Looks good to me!', 'no JSON block'], ['broken JSON', say('{"schemaVersion": 1,'), 'no JSON block'], ['another version', say({ ...base, schemaVersion: 2 }), 'wrong form at schemaVersion'],
    ['another axis', say({ ...base, axis: 'spec' }), 'is for “spec”'], ['a file that isn’t there', say({ ...base, inspected: ['src/other.ts'] }), '“src/other.ts” is no file'], ['an input that isn’t there', say({ ...base, inspected: ['input/other.md'] }), '“input/other.md” is no file'], ['a defect in what was put beside the commit', say({ ...base, findings: [{ ...finding, location: 'input/brief.md:1' }] }), '“input/brief.md” is no file'], ['a finding in another project', say({ ...base, findings: [{ ...finding, location: '../other/x.ts:1' }] }), 'is no file of this commit'],
    ['two findings with one id', say({ ...base, findings: [finding, finding] }), 'same id'], ['a test outside', say({ ...base, findings: [{ ...finding, test: { ...finding.test, file: '../../x.test.ts' } }] }), 'not a file inside the project'], ['a finding without a place', say({ ...base, findings: [{ ...finding, location: '' }] }), 'findings.0.location']
  ])('is refused with %s', (_name, text, problem) => {
    const result = read(text);
    expect(result).toHaveProperty('problem');
    expect('problem' in result ? result.problem : '').toContain(problem);
  });
  it('never puts an @file into the correction request, which Claude Code would open', () => {
    expect(correctionText('“@../secret” is no file')).not.toContain('@');
  });
});

describe('its outcome', () => {
  it('takes a name that is both in the project and beside the commit for what lies beside it, unless it says source/', () => {
    const both = (report: object) => readReport(say({ ...base, ...report }), 'standards', new Set(['input/brief.md']), beside);
    expect(both({ outcome: 'pass', findings: [], inspected: ['input/brief.md'] })).toMatchObject({ report: { status: 'inconclusive' } });
    expect(both({ outcome: 'pass', findings: [], inspected: ['source/input/brief.md'] })).toMatchObject({ report: { status: 'passed' } });
    expect(both({ findings: [{ ...finding, location: 'input/brief.md:1' }], inspected: [] })).toHaveProperty('problem');
    expect(both({ findings: [{ ...finding, location: 'source/input/brief.md:1' }], inspected: [] })).toMatchObject({ report: { status: 'changes' } });
  });
  it('is no pass when only the material beside the commit was read', () => {
    expect(read(say({ ...base, outcome: 'pass', findings: [], inspected: ['input/brief.md'] }))).toMatchObject({ report: { status: 'inconclusive' } });
  });
  const outcome = (outcome: string, ...findings: object[]) => { const result = read(say({ ...base, outcome, findings })); return 'report' in result ? result.report.status : result.problem; };
  it('is only a pass if nothing in it blocks and something was read', () => {
    expect(outcome('pass')).toBe('passed');
    expect(outcome('pass', finding)).toBe('inconclusive');
    expect(outcome('pass', { ...finding, classification: 'criterion' })).toBe('inconclusive');
    expect(read(say({ ...base, outcome: 'pass', findings: [], inspected: [] }))).toMatchObject({ report: { status: 'inconclusive' } });
  });
  it('E06: a preference changes nothing, and a suspicion is never a defect', () => {
    const taste = { ...finding, id: 'T1', classification: 'taste', test: undefined };
    const suspicion = { ...finding, id: 'S1', classification: 'suspicion', test: undefined };
    expect(outcome('changes_requested', taste)).toBe('passed');
    expect(outcome('pass', taste, suspicion)).toBe('passed');
    expect(outcome('changes_requested', suspicion)).toBe('inconclusive');
    expect(outcome('changes_requested')).toBe('inconclusive');
    const result = read(say({ ...base, findings: [taste, suspicion, finding, { ...finding, id: 'F2', test: null, path: [] }] }));
    expect('report' in result && result.report.findings.map(({ ref, actionable }) => [ref, actionable])).toEqual([['T1', false], ['S1', false], ['F1', true], ['F2', false]]);
  });
});

describe('E05: what Spec says of each criterion', () => {
  const unmet = { ...finding, classification: 'criterion' };
  const met = (id: string) => ({ id, result: 'pass', seen: 'It runs once.', evidence: ['source/src/a.ts:12'] });
  const fails = (id: string) => ({ id, result: 'fail', seen: 'It runs twice.', evidence: ['F1'] });
  const spec = (over: object) => readReport(say({ ...base, axis: 'spec', outcome: 'pass', findings: [], criteria: [met('AC1'), met('AC2')], ...over }), 'spec', known, beside, ['AC1', 'AC2']);
  it('is a pass only if every one is met', () => {
    expect(spec({})).toMatchObject({ report: { status: 'passed', criteria: [{ id: 'AC1', evidence: ['src/a.ts:12'] }, { id: 'AC2' }] } });
    expect(spec({ criteria: [met('AC1'), { id: 'AC2', result: 'unclear', seen: 'Which one?' }] })).toMatchObject({ report: { status: 'inconclusive', detail: expect.stringContaining('AC2 is met') } });
    expect(spec({ criteria: [met('AC1'), fails('AC2')], findings: [unmet] })).toMatchObject({ report: { status: 'inconclusive' } });
    expect(spec({ outcome: 'changes_requested', criteria: [met('AC1'), fails('AC2')], findings: [unmet] })).toMatchObject({ report: { status: 'changes', findings: [{ ref: 'F1', fails: ['AC2'], actionable: true }] } });
    expect(spec({ outcome: 'changes_requested', criteria: [met('AC1'), { id: 'AC2', result: 'unclear', seen: 'Which one?' }], findings: [{ ...finding, classification: 'taste' }] })).toMatchObject({ report: { status: 'inconclusive' } });
  });
  it.each([
    ['without one', { criteria: [met('AC1')] }, 'AC2 needs exactly one answer'], ['without any', { criteria: undefined }, 'AC1 needs exactly one answer'], ['with one twice', { criteria: [met('AC1'), met('AC1'), met('AC2')] }, 'AC1 needs exactly one answer'], ['with one nobody set', { criteria: [met('AC1'), met('AC2'), met('AC3')] }, '“AC3” is no criterion'],
    ['with a pass on nothing', { criteria: [met('AC1'), { ...met('AC2'), evidence: [] }] }, 'AC2 passes without any evidence'], ['with evidence from elsewhere', { criteria: [met('AC1'), { ...met('AC2'), evidence: ['../other.ts:1'] }] }, 'neither a finding nor a file'],
    ['with a failure that shows nothing', { outcome: 'changes_requested', criteria: [met('AC1'), { ...fails('AC2'), evidence: ['src/a.ts:1'] }] }, 'AC2 fails, but'], ['with a failure by taste', { outcome: 'changes_requested', criteria: [met('AC1'), fails('AC2')], findings: [{ ...finding, classification: 'taste' }] }, 'AC2 fails, but']
  ])('is refused %s', (_name, over, problem) => { expect(spec(over)).toMatchObject({ problem: expect.stringContaining(problem) }); });
});

it('knows which files a test may be put in', () => {
  for (const name of ['tests/a.test.ts', 'src/[id]/a.test.ts', 'a_test.go']) expect(safeTestFile(name), name).toBe(true);
  for (const name of ['../a.ts', '/etc/x', 'C:/x', '~/x', 'a//b', '.git/hooks/x', 'a/./b', 'a:b', 'a.', 'a/ ']) expect(safeTestFile(name), name).toBe(false);
});
