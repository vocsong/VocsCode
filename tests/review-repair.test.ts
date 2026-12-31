/** N03, N04: what confirms a finding, read from the builder's own tool events. */
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { answersOf, keepsChecks, packetMark, repairPacket, seenRepair } from '../src/main/review/repair';
import type { DescribedTest } from '../src/shared/review';
import type { TranscriptItem } from '../src/shared/types';

const cwd = path.resolve('repo');
const test: DescribedTest = { file: 'tests/a.test.ts', name: 'runs once', body: "it('runs once', () => {\n  expect(run()).toBe(1);\n});", failsWith: 'expected 2 to be 1' };
const command = 'npx vitest run tests/a.test.ts';
const failure = 'Exit code 1\n FAIL tests/a.test.ts > runs once\nAssertionError: expected 2 to be 1 // Object.is equality\n Tests 1 failed (1)';
const success = ' ✓ tests/a.test.ts (1 test)\n Tests 1 passed (1)';
let ids = 0;
const tool = (name: string, input: object, status: 'done' | 'error', output = ''): TranscriptItem => ({ id: `t${ids++}`, kind: 'tool', ts: 0, name, title: name, input, status, output });
const write = (file = test.file, content = `import { run } from '../src/a';\n${test.body}`) => tool('Write', { file_path: path.join(cwd, file), content }, 'done');
const fix = tool('Edit', { file_path: path.join(cwd, 'src/a.ts'), old_string: 'x', new_string: 'y' }, 'done');
const run = (output: string, status: 'done' | 'error', text = command) => tool('Bash', { command: text }, status, output);
const proof = (...items: TranscriptItem[]) => { const seen = seenRepair(items, [{ ref: 'F1', test }], cwd, 'claude'); return { ...seen.proofs.get('F1'), early: seen.early }; };

describe('N03', () => {
  it('confirms a test that fails as described before anything else changes, and passes afterwards', () => {
    expect(proof(write(), run(failure, 'error'), fix, run(success, 'done'))).toMatchObject({ state: 'confirmed', detail: 'It failed as described, and passed after the repair.', run: { command, exitCode: 1 }, passed: { command }, early: [] });
  });
  it('confirms it without a passing run, and says that is missing', () => {
    expect(proof(write(), run(failure, 'error'), fix)).toMatchObject({ state: 'confirmed', detail: expect.stringContaining('no passing run') });
    expect(proof(write(), run(failure, 'error'), fix, run(success, 'done'), write())).not.toHaveProperty('passed');
  });
  it('does not confirm one that passes, and names what was changed for it all the same', () => {
    expect(proof(write(), run(success, 'done'))).toMatchObject({ state: 'not-failing', early: [] });
    expect(proof(write(), run(success, 'done'), fix)).toMatchObject({ state: 'not-failing', early: ['src/a.ts'] });
  });
  it.each(['Error: Cannot find module "../src/a"', 'SyntaxError: Unexpected token', 'Error: Transform failed with 1 error', 'No test files found, exiting with code 1', "src/a.ts(1,1): error TS2304: Cannot find name 'x'. expected 2 to be 1"])('does not confirm one that can’t run: %s', (output) => {
    expect(proof(write(), run(`Exit code 1\n${output}`, 'error'))).toMatchObject({ state: 'not-failing', detail: expect.stringContaining('confirms nothing') });
  });
  it('does not confirm one that fails in another way', () => {
    expect(proof(write(), run('Exit code 1\nAssertionError: expected 3 to be 1', 'error'))).toMatchObject({ state: 'not-failing', detail: expect.stringContaining('another way') });
  });
  it('confirms nothing by a broken build, even one that was described, or without an exit code', () => {
    const broken = { ...test, failsWith: 'Cannot find module' };
    const seen = seenRepair([write(), run('Exit code 1\nError: Cannot find module "x"', 'error')], [{ ref: 'F1', test: broken }], cwd, 'claude');
    expect(seen.proofs.get('F1')).toMatchObject({ state: 'not-failing' });
    expect(proof(write(), run('expected 2 to be 1', 'error'))).toMatchObject({ state: 'not-failing' });
  });
  it.each(['cd other && npx vitest run a.test.ts', `${command} -t "something else"`, `${command}  `.replace('run tests', 'run  tests')])('does not take another run for the same test passing: %s', (other) => {
    expect(proof(write(), run(failure, 'error'), fix, run(success, 'done', other))).not.toHaveProperty('passed');
  });
  it('does not take a run of nothing for a passing test', () => {
    expect(proof(write(), run(failure, 'error'), fix, run('Tests  1 skipped (1)', 'done'))).not.toHaveProperty('passed');
    expect(proof(write(), run(failure, 'error'), fix, run('ℹ tests 1\nℹ pass 0\nℹ skipped 1', 'done'))).not.toHaveProperty('passed');
  });
  it.each(['ℹ tests 1\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0', '# tests 10\n# pass 10\n# skipped 0', 'Tests  1 passed | 1 skipped (2)', '=== 1 skipped, 1 passed in 0.1s ==='])('takes a summary that also counts skipped ones for a pass: %s', (output) => {
    expect(proof(write(), run(failure, 'error'), fix, run(output, 'done'))).toHaveProperty('passed');
  });
});

describe('files written from a shell', () => {
  // The steps of the first real builder, in the trial of 30 December 2026.
  const body = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { recover } from '../recover.mjs';\n\ntest('starts once', async () => {\n  let starts = 0;\n  await recover({ id: 'job-1' }, { find: async () => 'unknown', start: async () => { starts += 1; } });\n\n  assert.equal(starts, 0, `started again: ${starts} start(s)`);\n});";
  const described: DescribedTest = { file: 'tests/recover.test.mjs', name: 'starts once', body, failsWith: 'started again: 1 start(s)' };
  const bash = (text: string, output = '', status: 'done' | 'error' = 'done') => tool('Bash', { command: text }, status, output);
  const node = 'node --test tests/recover.test.mjs';
  const failed = bash(node, "Exit code 1\nTAP version 13\nnot ok 1 - starts once\n  failureType: 'testCodeFailure'\n  error: |-\n    started again: 1 start(s)\n\n    1 !== 0", 'error');
  const passed = bash(node, 'TAP version 13\nok 1 - starts once\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0');
  const added = bash(`mkdir -p tests && cat > tests/recover.test.mjs <<'EOF'\n${body}\nEOF`);
  const repaired = bash("cat > recover.mjs <<'EOF'\nexport async function recover() {}\nEOF");
  const see = (...items: TranscriptItem[]) => { const seen = seenRepair(items, [{ ref: 'F1', test: described }], cwd, 'claude'); return { ...seen.proofs.get('F1'), early: seen.early }; };

  it('count like those of the file tools', () => {
    expect(see(added, failed, repaired, passed)).toMatchObject({ state: 'confirmed', detail: 'It failed as described, and passed after the repair.', early: [] });
    expect(see(bash(`cat <<"END" > "tests/recover.test.mjs"\n${body}\nEND`), failed)).toMatchObject({ state: 'confirmed' });
  });
  it('make a file unknown again when a later command may have changed it, or when they failed', () => {
    expect(see(added, bash('echo x > tests/recover.test.mjs'), failed)).toMatchObject({ state: 'unseen' });
    expect(see(bash(`cat > tests/recover.test.mjs <<'EOF'\n${body}\nEOF`, 'No space left', 'error'), failed)).toMatchObject({ state: 'unseen' });
    expect(see(added, bash('sort a > recover.mjs'), failed)).toMatchObject({ state: 'unseen', early: ['recover.mjs'] });
  });
  it('are no change of the project when they lie outside it', () => {
    expect(see(added, bash('echo x > /tmp/notes.txt'), failed, repaired, passed)).toMatchObject({ state: 'confirmed', early: [] });
  });
  it('show a changed check, and a source file that was changed first', () => {
    expect(see(bash(`cat > tests/recover.test.mjs <<'EOF'\n${body.replace('starts, 0', 'starts, 1')}\nEOF`), failed)).toMatchObject({ state: 'unseen', changedTest: { described: body } });
    expect(see(added, repaired, failed)).toMatchObject({ state: 'unseen', early: ['recover.mjs'] });
  });
  it.each([['no quotes, where the shell fills in', `cat > tests/recover.test.mjs <<EOF\n${body}\nEOF`], ['another folder', `cd other && cat > tests/recover.test.mjs <<'EOF'\n${body}\nEOF`], ['no end', `cat > tests/recover.test.mjs <<'EOF'\n${body}`],
    ['another text around it, which writes nothing', `: <<'OUTER'\ncat > tests/recover.test.mjs <<'EOF'\n${body}\nEOF\nOUTER`], ['a condition before it', `false && cat > tests/recover.test.mjs <<'EOF'\n${body}\nEOF`], ['more after it', `cat > tests/recover.test.mjs <<'EOF'\n${body}\nEOF\necho x > tests/recover.test.mjs`], ['an early end', `cat > tests/recover.test.mjs <<'EOF'\nEOF\n${body}\nEOF`]])('count for nothing with %s', (_name, text) => {
    expect(see(bash(text), failed)).toMatchObject({ state: 'unseen' });
  });
});

describe('what an independent verifier got past the rule', () => {
  const one = (described: DescribedTest, ...items: TranscriptItem[]) => seenRepair(items, [{ ref: 'F1', test: described }], cwd, 'claude').proofs.get('F1');
  const plain: DescribedTest = { ...test, body: "it('runs once', () => { throw new Error('started again'); });", failsWith: 'started again' };
  const said = 'Exit code 1\nFAIL runs once\nstarted again';
  it('a file name that was only printed is no file', () => {
    expect(one(plain, run(`> ${test.file}`, 'done', `echo '> ${test.file}'`), run(said, 'error'))).toMatchObject({ state: 'unseen' });
  });
  it('a test without a known word of checking is compared all the same', () => {
    expect(one(plain, write(test.file, 'throw new Error("started again");'), run(said, 'error'))).toMatchObject({ state: 'unseen', changedTest: { described: plain.body } });
    expect(one(plain, write(test.file, plain.body), run(said, 'error'))).toMatchObject({ state: 'confirmed' });
  });
  it.each([`node --eval="x" ${test.file}`, `node --print=x ${test.file}`, `node -pe x ${test.file}`, `node -e"x" ${test.file}`, `node --import ./x.mjs ${test.file}`, `node -r ./x.cjs ${test.file}`, `python -c "x" ${test.file}`])('code in the command is no run of the test: %s', (text) => {
    expect(proof(write(), run(failure, 'error', text))).toMatchObject({ state: 'unseen' });
  });
  it('something else that fails with the same words is not the test', () => {
    expect(proof(write(), run('Exit code 1\nnot ok 1 - unrelated\nexpected 2 to be 1', 'error'))).toMatchObject({ state: 'not-failing' });
    expect(proof(write(test.file, test.body.replace('  expect', "  throw new Error('expected 2 to be 1');\n  expect")), run(failure, 'error'))).toMatchObject({ state: 'unseen', changedTest: { described: test.body } });
  });
  it('a shell that went to another folder neither writes nor runs the project’s test', () => {
    const away = run('', 'done', 'cd other');
    const added = run('', 'done', `cat > ${test.file} <<'EOF'\n${test.body}\nEOF`);
    expect(proof(away, added, run(failure, 'error'))).toMatchObject({ state: 'unseen' });
    expect(proof(write(), away, run(failure, 'error'))).toMatchObject({ state: 'unseen' });
    expect(proof(write(), run(failure, 'error', `cd other && ${command}`))).toMatchObject({ state: 'unseen' });
    expect(proof(away, run('', 'done', `cd "${cwd}" && git status`), added, run(failure, 'error'))).toMatchObject({ state: 'confirmed' });
  });
});

describe('N04', () => {
  it('believes nothing the app did not see', () => {
    expect(proof()).toMatchObject({ state: 'unseen', detail: 'The app did not see the builder add the described test.' });
    expect(proof(write())).toMatchObject({ state: 'unseen', detail: 'The app saw no run of the test.' });
    expect(proof(write(), fix, run(failure, 'error'))).toMatchObject({ state: 'unseen', detail: expect.stringContaining('after other files') });
    expect(proof(write(), { id: 'a', kind: 'assistant', ts: 0, text: `I ran ${command}: ${failure}` })).toMatchObject({ state: 'unseen' });
  });
  it.each([
    `echo "${command}"; echo "expected 2 to be 1"; exit 1`, `${command} || echo "expected 2 to be 1"`, `${command} | tail -20`, 'cat tests/a.test.ts', `printf 'expected 2 to be 1' tests/a.test.ts`, `node -e "throw 'expected 2 to be 1'" tests/a.test.ts`, 'npx vitest run tests/other.test.ts', `${command}\necho x`, `${command} $(echo x)`
  ])('does not take this for a run of the test: %s', (text) => {
    expect(proof(write(), run(failure, 'error', text))).toMatchObject({ state: 'unseen' });
  });
  it.each([command, `cd "${cwd}" && ${command}`, `${command} 2>&1`, `CI=1 ${command}`, `npm test -- ${test.file}`, 'pytest a.test.ts'])('takes this for one: %s', (text) => {
    expect(proof(write(), run(failure, 'error', text))).toMatchObject({ state: 'confirmed' });
  });
  it('shows a changed check beside the described one, and confirms nothing by it', () => {
    const weaker = "it('runs once', () => {\n  expect(run()).toBeGreaterThan(0);\n});";
    expect(proof(write(test.file, weaker), run(failure, 'error'), fix)).toMatchObject({ state: 'unseen', changedTest: { described: test.body, actual: weaker } });
    expect(proof(write(), run(failure, 'error'))).not.toHaveProperty('changedTest');
  });
  it('sees a test that is switched off or weakened', () => {
    expect(keepsChecks(test.body, test.body)).toBe(true);
    expect(keepsChecks(test.body, `// first\n${test.body.replaceAll('  ', '\t')}`)).toBe(true);
    expect(keepsChecks(test.body, test.body.replace("it('", "it.skip('"))).toBe(false);
    expect(keepsChecks(test.body, test.body.replace('toBe(1)', 'toBe(2)'))).toBe(false);
  });
});

describe('the packet', () => {
  const packet = repairPacket({ id: 'op_1', head: 'a'.repeat(40), brief: 'Do it', uncommitted: ['notes.md'], findings: [{ ref: 'F1', classification: 'defect', impact: 'i', location: 'src/a.ts:1', expected: 'e', observed: 'o', path: ['a'], test: { ...test, body: '````\nx' } }] });
  it('can be found again, names the test and keeps the user’s own edits', () => {
    expect(packet).toContain(packetMark('op_1'));
    expect(packet).toContain('It should fail with: expected 2 to be 1');
    expect(packet).toContain('- notes.md');
  });
  it('keeps what a reviewer wrote inside its block', () => { expect(packet).toContain('`````\n````\nx\n`````'); });
});

it('reads one answer per finding, and only for findings that were sent', () => {
  const answers = answersOf('Done.\n- **F1**: fixed\nF2: not confirmed, because it passes\nF3: disputed: by design\nF9: fixed\nNote: fixed', ['F1', 'F2', 'F3']);
  expect([...answers]).toEqual([['F1', { said: 'fixed', reason: '' }], ['F2', { said: 'not-confirmed', reason: 'because it passes' }], ['F3', { said: 'disputed', reason: 'by design' }]]);
});
