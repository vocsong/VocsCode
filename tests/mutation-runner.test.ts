/** The runner of `scripts/mutation/`, on a tiny project with a real Vitest: what it calls a catch, and that it leaves nothing behind. */
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, it } from 'vitest';
import { BREAKS } from '../scripts/mutation/list.mjs';
import { checkList, runMutations, type Break } from '../scripts/mutation/run.mjs';
import { createTempDirs } from './support/temp-dir';

const RUNNER = path.resolve(import.meta.dirname, '../scripts/mutation/run.mjs');
const tempDir = createTempDirs('mutation-runner-');
const RULE = `export const allowed = (sha, head) => sha === head;
export const untested = () => 3;
export const twice = () => [7, 7];
export const settled = () => Promise.resolve(1);
`;
const TESTS = `import { describe, expect, it } from 'vitest';
import { allowed, settled } from '../src/rule.js';
describe('a commit', () => {
  it('counts only for itself (1 + 1)', () => { expect(allowed('a', 'b')).toBe(false); });
});
it('comes to an end', { timeout: 500 }, async () => { expect(await settled()).toBe(1); });
it('is red anyway', () => { expect(allowed('a', 'a')).toBe(false); });
`;
const OWN = 'a commit counts only for itself (1 + 1)';
const entry = (id: string, find: string, replace: string, test = OWN): Break => ({ id, why: 'For the test.', file: 'src/rule.js', find, replace, testFile: 'tests/rule.test.js', test });
const STALE = entry('stale', 'sha === head', 'true');

function project() {
  const base = tempDir();
  const [root, dir] = [path.join(base, 'project'), path.join(base, 'copies')];
  for (const folder of [path.join(root, 'src'), path.join(root, 'tests'), dir]) mkdirSync(folder, { recursive: true });
  for (const [name, text] of [['package.json', '{"type":"module"}'], ['vitest.config.js', 'export default {};'], ['src/rule.js', RULE], ['tests/rule.test.js', TESTS]] as const) writeFileSync(path.join(root, name), text);
  execFileSync('git', ['init', '-q'], { cwd: root });
  /** The project as it was, and no copy left. The link's target is this checkout's own. */
  const untouched = () => {
    expect(readFileSync(path.join(root, 'src/rule.js'), 'utf8')).toBe(RULE);
    expect(readdirSync(root).sort()).toEqual(['.git', 'package.json', 'src', 'tests', 'vitest.config.js']);
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(createRequire(import.meta.url).resolve('vitest/package.json'))).toBe(true);
  };
  return { base, root, dir, untouched };
}

it('tells a catch from everything that only looks like one, and puts the code back after each', async () => {
  const { root, dir, untouched } = project();
  const found = await runMutations({ root, dir, atOnce: 2, list: [
    STALE,
    entry('nobody-looks', '() => 3', '() => 4'),
    entry('gone', 'sha == head', 'true'),
    entry('double', '7', '8'),
    { ...STALE, id: 'no-file', file: 'src/old.js' },
    entry('no-code', 'sha === head', 'sha === ='),
    entry('no-assertion', 'sha === head', 'missing.value'),
    entry('no-test', 'sha === head', 'true', 'a commit counts only for itself'),
    entry('red', 'sha === head', 'sha !== head', 'is red anyway'),
    entry('hangs', 'Promise.resolve(1)', 'new Promise(() => undefined)', 'comes to an end'),
    // Each begins with the code as it was, whatever came before it in the same copy.
    entry('nobody-looks-again', '() => 3', '() => 5')
  ] });
  expect(found.map(({ id, status }) => [id, status])).toEqual([
    ['stale', 'caught'], ['nobody-looks', 'survived'], ['gone', 'invalid'], ['double', 'invalid'], ['no-file', 'invalid'], ['no-code', 'invalid'],
    ['no-assertion', 'invalid'], ['no-test', 'invalid'], ['red', 'invalid'], ['hangs', 'timed-out'], ['nobody-looks-again', 'survived']
  ]);
  const detail = Object.fromEntries(found.map((one) => [one.id, one.detail]));
  expect(detail.stale).toContain('AssertionError: expected true to be false');
  expect(detail.gone).toContain('0 times, not once');
  expect(detail.double).toContain('2 times, not once');
  expect(detail['no-assertion']).toContain('not on an assertion: ReferenceError');
  expect(detail.red).toContain('Without the break');
  untouched();
});

it('ends a run that no longer answers, and calls it timed out', async () => {
  const { root, dir, untouched } = project();
  const [found] = await runMutations({ root, dir, timeoutMs: 12_000, list: [entry('busy', 'sha === head', '{ for (;;); }')] });
  expect(found).toMatchObject({ status: 'timed-out' });
  untouched();
});

/** Starts the real command on a break that never ends, and waits until the copy holds it. */
async function midway({ base, root, dir }: ReturnType<typeof project>) {
  const list = path.join(base, 'list.mjs');
  // Without a limit of its own, so it is still at it when the runner is ended.
  writeFileSync(path.join(root, 'tests/rule.test.js'), TESTS.replace('timeout: 500', 'timeout: 600_000'));
  writeFileSync(list, `export const BREAKS = ${JSON.stringify([entry('hangs', 'Promise.resolve(1)', 'new Promise(() => undefined)', 'comes to an end')])};`);
  const child = spawn(process.execPath, [RUNNER, '--root', root, '--list', list, '--dir', dir], { stdio: 'ignore' });
  const ended = new Promise<number | null>((resolve) => { child.once('exit', resolve); });
  await expect.poll(() => readdirSync(dir).some((name) => {
    const file = path.join(dir, name, 'copy-1/src/rule.js');
    return existsSync(file) && readFileSync(file, 'utf8').includes('new Promise');
  }), { timeout: 60_000 }).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  return { child, ended };
}

it('leaves the checkout alone when it is killed in the middle, and the next run clears up', async () => {
  const at = project();
  const { child, ended } = await midway(at);
  child.kill('SIGKILL');
  await ended;
  expect(readFileSync(path.join(at.root, 'src/rule.js'), 'utf8')).toBe(RULE);
  expect(readdirSync(at.dir)).toHaveLength(1);
  const warnings: string[] = [];
  expect(await runMutations({ root: at.root, dir: at.dir, list: [STALE], warn: (text) => { warnings.push(text); } })).toMatchObject([{ status: 'caught' }]);
  expect(warnings).toEqual([]);
  at.untouched();
});

it.runIf(process.platform !== 'win32')('clears up at once when it is asked to end', async () => {
  const at = project();
  const { child, ended } = await midway(at);
  child.kill('SIGTERM');
  expect(await ended).toBe(143);
  at.untouched();
});

it('takes no list that would look good without having tried anything', () => {
  expect(() => checkList([])).toThrow('no breaks');
  expect(() => checkList([STALE, STALE])).toThrow('Two entries');
  expect(() => checkList([{ ...STALE, replace: STALE.find }])).toThrow('changes nothing');
  expect(() => checkList([{ ...STALE, file: '../x.js' }])).toThrow('outside the project');
  expect(() => checkList([{ ...STALE, test: '' }])).toThrow('no “test”');
  expect(() => checkList(BREAKS)).not.toThrow();
});
