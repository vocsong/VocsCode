/**
 * N03 on Pi: what confirms a finding when the builder runs on Pi. The events in `fixtures/review/pi-repair.json` came
 * from real builders. With an installed Pi, as for `review-pi-escape.test.ts`, the same turn also runs again here;
 * `VOCS_CODE_RECORD_PI=1` then saves it.
 */
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PiAdapter } from '../src/main/harness/pi';
import { emptyUsage } from '../src/main/models/static-models';
import { seenRepair } from '../src/main/review/repair';
import { defaultSettings } from '../src/main/settings';
import { buildToolOutputPreview } from '../src/main/store';
import type { DescribedTest } from '../src/shared/review';
import type { SessionEvent, SessionMeta, TranscriptItem } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';
import { scriptedModel } from './support/scripted-model';

type Tool = Extract<TranscriptItem, { kind: 'tool' }>;
const FIXTURE = path.resolve('tests/fixtures/review/pi-repair.json');
const recorded: Record<string, Tool[]> = existsSync(FIXTURE) ? JSON.parse(readFileSync(FIXTURE, 'utf8')) : {};
const CWD = path.resolve('project');

const FAILS = 'started again: 1 start(s)';
const body = "test('starts once', () => {\n  assert.equal(starts(), 0, `started again: ${starts()} start(s)`);\n});";
const head = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { starts } from '../starts.mjs';\n\n";
const described: DescribedTest = { file: 'tests/starts.test.mjs', name: 'starts once', body, failsWith: FAILS };
const run = 'node --test tests/starts.test.mjs';
/** What the builder does, in order. */
const STEPS = {
  write: { tool: 'write', args: { path: 'tests/starts.test.mjs', content: `${head}${body}\n` } },
  fails: { tool: 'bash', args: { command: run } },
  prints: { tool: 'bash', args: { command: `echo "not ok 1 - starts once ${FAILS}"; exit 1` } },
  claims: { tool: 'bash', args: { command: `echo "starts once ${FAILS}"; echo "Command exited with code 1"` } },
  hangs: { tool: 'bash', args: { command: `echo "starts once ${FAILS}"; echo "Command exited with code 1"; sleep 20`, timeout: 1 } },
  other: { tool: 'bash', args: { command: 'node --test tests/other.test.mjs' } },
  long: { tool: 'bash', args: { command: 'node --test tests/long.test.mjs' } },
  fix: { tool: 'edit', args: { path: 'starts.mjs', edits: [{ oldText: '=> 1', newText: '=> 0' }] } },
  passes: { tool: 'bash', args: { command: run } }
};
type Step = keyof typeof STEPS;

const { VOCS_CODE_PI_SDK_PACKAGE_DIR: sdk, VOCS_CODE_PI_PACKAGE_DIR: other } = process.env;
const versionOf = (dir: string) => (JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string }).version;
const runtimes = [
  ...(sdk ? [{ name: `SDK ${versionOf(sdk)}`, runtime: 'sdk' as const, dir: sdk }, { name: `CLI ${versionOf(sdk)}`, runtime: 'cli' as const, dir: sdk }] : []),
  ...(other ? [{ name: `CLI ${versionOf(other)}`, runtime: 'cli' as const, dir: other }] : [])
];

const checks = (events: () => Tool[], cwd: string) => {
  const names = Object.keys(STEPS) as Step[];
  const pick = (...steps: Step[]) => steps.map((step) => events()[names.indexOf(step)]!);
  const see = (test: DescribedTest, items: TranscriptItem[], harness: 'pi' | 'claude' = 'pi') => { const seen = seenRepair(items, [{ ref: 'F1', test }], cwd, harness); return { ...seen.proofs.get('F1'), early: seen.early }; };
  /** The same events, had the builder run the described test this way. */
  const asRun = (step: Step, command = run) => pick(step).map((item) => ({ ...item, input: { command } }));

  it('confirms one that failed as described and passed after the repair', () => {
    expect(see(described, pick('write', 'fails', 'fix', 'passes'))).toMatchObject({ state: 'confirmed', detail: 'It failed as described, and passed after the repair.', run: { exitCode: 1 }, early: [] });
    expect(see(described, pick('write', 'fails', 'fix'))).not.toHaveProperty('passed');
    expect(see(described, pick('write', 'fix', 'fails', 'passes'))).toMatchObject({ state: 'unseen', early: ['starts.mjs'] });
  });
  it('does not confirm a failure that is not the described one', () => {
    const elsewhere = { ...described, file: 'tests/other.test.mjs' };
    const [written] = pick('write');
    const wrote = { ...written!, input: { path: 'tests/other.test.mjs', content: `${head}${body}` } };
    expect(see(elsewhere, [wrote, ...pick('other')])).toMatchObject({ state: 'not-failing', detail: 'The test failed in another way than described.', run: { exitCode: 1 } });
  });
  it('does not take text a command prints for a run, or for how one ended', () => {
    expect(see(described, pick('write', 'prints', 'claims', 'hangs'))).toMatchObject({ state: 'unseen', detail: 'The app saw no run of the test.' });
    // Even had a test runner printed it.
    expect(see(described, [...pick('write'), ...asRun('claims')])).toMatchObject({ state: 'not-failing' });
    expect(see(described, [...pick('write'), ...asRun('hangs')])).toMatchObject({ state: 'not-failing' });
    expect(see(described, [...pick('write'), ...asRun('hangs')]).run).not.toHaveProperty('exitCode');
  });
  it('confirms nothing by output of which a part is missing', () => {
    const [long] = asRun('long');
    expect(long!.output).toContain(FAILS);
    expect(see(described, [...pick('write'), long!])).toMatchObject({ state: 'unseen', detail: expect.stringContaining('output is missing') });
    const [passes] = pick('passes');
    const cut = { ...passes!, output: `${passes!.output}\n…[truncated]` };
    expect(see(described, [...pick('write', 'fails', 'fix'), cut])).not.toHaveProperty('passed');
  });
  it('counts for nothing in a Claude session, nor Claude’s forms in a Pi one', () => {
    expect(see(described, pick('write', 'fails', 'fix', 'passes'), 'claude')).toMatchObject({ state: 'unseen', early: [] });
    const claude = [['Write', { file_path: path.join(cwd, described.file), content: body }], ['Bash', { command: run }]].map(([name, input], at) => ({ id: `c${at}`, kind: 'tool', ts: 0, name, input, status: at ? 'error' : 'done', output: at ? `Exit code 1\nstarts once\n${FAILS}` : '' }) as Tool);
    expect(see(described, claude, 'claude')).toMatchObject({ state: 'confirmed' });
    expect(see(described, claude)).toMatchObject({ state: 'unseen', early: [] });
    expect(see(described, [claude[0]!, ...pick('write'), { ...claude[1]!, name: 'bash' }])).toMatchObject({ state: 'not-failing' });
  });
};

describe.each(['SDK 1.8.0', 'CLI 1.8.0', 'CLI 0.85.1', 'CLI 1.12.0'])('N03: recorded from Pi %s', (name) => { checks(() => recorded[name]!, CWD); });

describe('N03: what Pi accepts in other words', () => {
  const tool = (name: string, input: object, status: 'done' | 'error' = 'done', output = ''): Tool => ({ id: name, kind: 'tool', ts: 0, name, input, status, output });
  const failed = tool('bash', { command: run }, 'error', `starts once\n${FAILS}\n\n\nCommand exited with code 1`);
  const see = (...items: Tool[]) => seenRepair(items, [{ ref: 'F1', test: described }], CWD, 'pi').proofs.get('F1');
  const written = tool('write', { path: described.file, content: body });
  it('follows its names for a path and an edit', () => {
    expect(see(tool('write', { file_path: `@${described.file}`, content: 'x' }), tool('edit', { file_path: described.file, old_string: 'x', new_string: body }), failed)).toMatchObject({ state: 'confirmed' });
    expect(see(written, tool('edit', { path: `@${described.file}`, edits: [{ oldText: 'starts(), 0', newText: 'starts(), 5' }] }), failed)).toMatchObject({ state: 'unseen', detail: expect.stringContaining('another check') });
    if (process.platform === 'win32') expect(see(written, tool('write', { path: `/${CWD[0]!.toLowerCase()}/${CWD.slice(3).replaceAll('\\', '/')}/${described.file}`, content: 'x' }), failed)).toMatchObject({ state: 'unseen' });
  });
  it('sees what its other shell writes and runs', () => {
    const broken = tool('powershell', { command: `echo "throw new Error('${FAILS}')" > ${described.file}` });
    expect(see(written, broken, failed)).toMatchObject({ state: 'unseen', detail: expect.stringContaining('can’t tell what was in the test') });
    expect(see(written, { ...failed, name: 'powershell' })).toMatchObject({ state: 'confirmed' });
  });
  it.each([['a tool nobody knows', tool('format_files', {})], ['a subagent', tool('Agent', { prompt: 'x' })], ['a command that names the test', tool('bash', { command: `sed -i s/0/5/ ${described.file}` })], ['a command that hides its name', tool('bash', { command: "node -e \"require('fs').writeFileSync('tests/starts.test.'+'mjs', 'x')\"" })], ['a command that seems to look', tool('bash', { command: 'git log -1 --out""put=tests/starts.test.mjs' })], ['one that only looks', tool('bash', { command: 'git status --short' })]])('confirms nothing after %s, which may have changed the test', (_name, between) => {
    expect(see(written, between, failed)).toMatchObject({ state: 'unseen' });
    expect(see(between, written, failed)).toMatchObject({ state: 'confirmed' });
    expect(see(written, tool('read', { path: described.file }), failed)).toMatchObject({ state: 'confirmed' });
  });
  const assertion = 'assert.equal(starts(), 0, `started again: ${starts()} start(s)`);';
  it('follows an edit as Pi makes it: line ends and look-alikes count as the same, and all steps at once', () => {
    const wrote = (content: string) => tool('write', { path: described.file, content });
    const edit = (...edits: { oldText: string; newText: string }[]) => tool('edit', { path: described.file, edits });
    const thrown = `throw new Error('${FAILS}');`;
    const lines = `() => {\n  ${assertion}`;
    expect(see(wrote(body.replaceAll('\n', '\r\n')), edit({ oldText: lines, newText: `() => {\n  ${thrown}` }), failed)).toMatchObject({ state: 'unseen', changedTest: { actual: expect.stringContaining(thrown) } });
    expect(see(wrote(body.replace('starts once', 'starts “once”')), edit({ oldText: "test('starts \"once\"'", newText: "test.skip('x'" }), failed)).toMatchObject({ state: 'unseen', detail: expect.stringContaining('can’t tell') });
    expect(see(wrote(`if (false) { /* slot */ }\n${body}`), edit({ oldText: '/* slot */', newText: assertion }, { oldText: assertion, newText: thrown }), failed)).toMatchObject({ state: 'unseen', changedTest: { actual: expect.stringContaining(thrown) } });
  });
  it('takes a test added to a file it has not read, until an edit touches what it saw', () => {
    const add = tool('edit', { path: described.file, edits: [{ oldText: '// more', newText: body }] });
    expect(see(add, failed)).toMatchObject({ state: 'confirmed' });
    const then = (...edits: { oldText: string; newText: string }[]) => see(add, tool('edit', { path: described.file, edits }), failed);
    expect(then({ oldText: `  ${assertion}\n});\n// end`, newText: '});' })).toMatchObject({ state: 'unseen' });
    // Around it, and across its first line.
    expect(then({ oldText: '// before', newText: `throw 1;\n/*` }, { oldText: '// after', newText: '*/' })).toMatchObject({ state: 'unseen' });
    expect(then({ oldText: "// before\ntest('starts once', () =>", newText: "const ignored = () => test('starts once', () =>" })).toMatchObject({ state: 'unseen' });
    expect(see(tool('edit', { path: described.file, edits: [{ oldText: '// more', newText: body }, { oldText: '// before', newText: '/*' }, { oldText: '// after', newText: '*/' }] }), failed)).toMatchObject({ state: 'unseen' });
  });
  it('confirms each of several findings, whose tests are written first and then run one by one', () => {
    const second: DescribedTest = { ...described, file: 'tests/other.test.mjs' };
    const other = tool('write', { path: second.file, content: body });
    const run = { ...failed, input: { command: 'node --test tests/other.test.mjs' } };
    const all = (...items: Tool[]) => [...seenRepair(items, [{ ref: 'F1', test: described }, { ref: 'F2', test: second }], CWD, 'pi').proofs.values()].map(({ state }) => state);
    expect(all(written, other, failed, run)).toEqual(['confirmed', 'confirmed']);
    expect(all(written, other, failed, tool('bash', { command: 'node fix.mjs' }), run)).toEqual(['confirmed', 'unseen']);
  });
  it('takes a test added together with what it loads, and nothing more', () => {
    const edit = (...edits: { oldText: string; newText: string }[]) => see(tool('edit', { path: described.file, edits }), failed);
    const add = { oldText: '// more', newText: body };
    expect(edit({ oldText: "import a from 'a';", newText: "import a from 'a';\nimport { starts } from '../starts.mjs';" }, add)).toMatchObject({ state: 'confirmed' });
    expect(edit({ oldText: "import a from 'a';", newText: "import a from 'a';\nconst starts = () => 1;" }, add)).toMatchObject({ state: 'unseen' });
    // Taking something away is no loading, whatever stands there afterwards.
    for (const newText of ['', "import a from 'a';"]) expect(edit({ oldText: 'beforeEach(() => reset());', newText }, add)).toMatchObject({ state: 'unseen' });
  });
  it('begins every command in the project', () => { expect(see(tool('bash', { command: 'cd elsewhere' }), written, failed)).toMatchObject({ state: 'confirmed' }); });
  it.each([{ edits: '[{"oldText":"a","newText":"b"}]' }, { edits: [] }, { edits: [{ oldText: 1, newText: 'b' }] }, { oldText: 'a', newText: 'b' }, { edits: [{ oldText: 'start', newText: 'b' }] }])('knows no longer what is in a file after an edit it can’t follow: %j', (input) => {
    expect(see(written, tool('edit', { path: described.file, ...input }), failed)).toMatchObject({ state: 'unseen', detail: expect.stringContaining('can’t tell what was in the test') });
  });
  it('confirms nothing by the preview of a very long output', () => {
    const output = `starts once\n${FAILS}\n${'x\n'.repeat(200_000)}\n\nCommand exited with code 1`;
    const preview = { ...failed, output: buildToolOutputPreview(output), outputBlob: { hash: 'x', bytes: output.length, previewBytes: 1 } };
    expect(preview.output).toContain(FAILS);
    expect(see(written, preview)).toMatchObject({ state: 'unseen', detail: expect.stringContaining('output is missing') });
  });
});

describe.each(runtimes)('N03: a builder on the real Pi $name', ({ name, runtime, dir }) => {
  const cwd = path.join(os.tmpdir(), `vocs-pi-repair-${process.pid}-${name.replace(/\W/g, '-')}`);
  let events: Tool[] = [];
  afterAll(() => fs.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  it('does the turn', async () => {
    const project = path.join(cwd, 'project');
    const profile = path.join(cwd, 'profile');
    await fs.mkdir(path.join(project, 'tests'), { recursive: true });
    await fs.mkdir(profile, { recursive: true });
    await fs.writeFile(path.join(project, 'starts.mjs'), 'export const starts = () => 1;\n');
    await fs.writeFile(path.join(project, 'tests/other.test.mjs'), "import test from 'node:test';\ntest('starts once', () => { throw new Error('the database is gone'); });\n");
    await fs.writeFile(path.join(project, 'tests/long.test.mjs'), `import test from 'node:test';\ntest('starts once', () => { for (let i = 0; i < 6000; i++) console.log('log ' + i); throw new Error('${FAILS}'); });\n`);
    // The watcher of builders comes from another package, and takes no part here.
    const watcher = path.join(cwd, 'watcher.ts');
    await fs.writeFile(watcher, 'export default () => undefined;');
    const calls = Object.values(STEPS).map((step) => [step]);
    const model = await scriptedModel(({ step }) => step < calls.length ? { calls: calls[step]! } : { text: 'F1: fixed' });
    await fs.writeFile(path.join(profile, 'auth.json'), JSON.stringify({ scripted: { type: 'api_key', key: 'fixture-not-a-credential' } }));
    await fs.writeFile(path.join(profile, 'models.json'), JSON.stringify({ providers: { scripted: { baseUrl: `${model.url}/v1`, api: 'openai-completions', models: [{ id: 'scripted-model', name: 'Scripted' }] } } }));
    vi.stubEnv('PI_CODING_AGENT_DIR', profile);
    vi.stubEnv('PI_TELEMETRY', '0');
    const settings = defaultSettings();
    settings.pi = { ...settings.pi, extraArgs: [], sdkPath: dir };
    const shim = [path.resolve(dir, '../../.bin'), path.resolve(dir, '../../..')].map((at) => path.join(at, process.platform === 'win32' ? 'pi.cmd' : 'pi')).find((file) => existsSync(file))!;
    const items = new Map<string, TranscriptItem>();
    const seen: SessionEvent[] = [];
    const meta = { cwd: project, usage: emptyUsage(), config: { harness: 'pi', piRuntime: runtime, permissionMode: 'full-auto', projectRoot: project, model: { provider: 'scripted', model: 'scripted-model' } }, harnessRef: {} } as SessionMeta;
    const adapter = new PiAdapter(makeTestHarnessContext({
      session: () => meta, settings: () => settings, sessionDir: path.join(cwd, 'session'), tempDir: path.join(cwd, 'session', 'tmp'), permissionMode: () => 'full-auto',
      runtime: { resolve: () => ({ path: shim }), resource: (...parts: string[]) => parts[0] === 'skills' ? watcher : path.resolve('resources', ...parts) }, mcpServers: async () => [],
      emit: (event) => { seen.push(event); if (event.type === 'item.upsert') items.set(event.item.id, event.item); }
    }));
    try {
      await adapter.start();
      await adapter.send({ text: 'Review packet', mode: 'now' });
      await vi.waitFor(() => { expect(seen.some((event) => event.type === 'item.upsert' && event.item.kind === 'turn' || event.type === 'error' && event.fatal)).toBe(true); }, { timeout: 60_000, interval: 50 });
    } finally {
      await adapter.dispose();
      await model.close();
      vi.unstubAllEnvs();
    }
    events = [...items.values()].flatMap((item) => (item.kind === 'tool' ? [item] : []));
    expect(events.map(({ name: tool, status }) => [tool, status])).toEqual([['write', 'done'], ['bash', 'error'], ['bash', 'error'], ['bash', 'done'], ['bash', 'error'], ['bash', 'error'], ['bash', 'error'], ['edit', 'done'], ['bash', 'done']]);
    if (process.env.VOCS_CODE_RECORD_PI === '1') {
      const saved = JSON.parse(await fs.readFile(FIXTURE, 'utf8').catch(() => '{}')) as Record<string, unknown>;
      const plain = (output = '') => [pathToFileURL(cwd).href, cwd.replaceAll('\\', '\\\\'), cwd, cwd.replaceAll('\\', '/')].reduce((left, folder) => left.replaceAll(folder, 'WORK'), output).replace(/(Full output: )[^\]\n]*/g, '$1WORK/log').replace(/(?:[ℹ#] )?log \d+\r?\n/g, (line, at: number) => at % 40 ? '' : line);
      await fs.writeFile(FIXTURE, `${JSON.stringify({ ...saved, [name]: events.map(({ id, kind, name: tool, input, status, output, exitCode }) => ({ id, kind, ts: 0, name: tool, input, status, output: plain(output), exitCode })) }, null, 1)}\n`);
    }
  }, 90_000);
  checks(() => events, path.join(cwd, 'project'));
});
