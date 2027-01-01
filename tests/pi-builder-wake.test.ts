import { execFile, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import activate from '../node_modules/vstack/skills/vfeature/pi/builder-wake';

const { watchSpawn } = vi.hoisted(() => ({ watchSpawn: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: watchSpawn.mockImplementation((node, args, options) =>
    actual.spawn(node, [...args, '--interval-min', '0.002'], options)) };
});

const builders = fileURLToPath(new URL('../node_modules/vstack/skills/vcore/scripts/builders.mjs', import.meta.url));
const cli = (...args: string[]) => promisify(execFile)(node, [builders, ...args], { timeout: 15_000 });
const run = 'feature-run';
let root: string;
let state: string;
const node = process.execPath;
let shutdown: (() => void) | undefined;
const started: { state: string; id: string }[] = [];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'vocs builder wake '));
  state = path.join(root, '.vocs-code', 'playbooks');
  await mkdir(state, { recursive: true });
  watchSpawn.mockClear();
});

afterEach(async () => {
  shutdown?.();
  shutdown = undefined;
  await Promise.all(watchSpawn.mock.results.map(async (result) => {
    if (result.type !== 'return') return;
    const value: ChildProcess = result.value;
    if (value.exitCode === null && value.signalCode === null) {
      await new Promise<void>((resolve) => {
        value.once('close', () => resolve());
        value.kill();
      });
    }
  }));
  try {
    for (const builder of started.splice(0)) await cli('stop', '--state', builder.state, '--run', run, '--id', builder.id);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});

const fakeBuilder = `
  const fs = require('node:fs');
  const file = process.env.VOCS_BUILDER_STATUS;
  fs.writeFileSync(process.argv[1] + '.up', '');
  const timer = setInterval(() => {
    if (!fs.existsSync(process.argv[1])) return;
    if (fs.readFileSync(process.argv[1], 'utf8') === 'silent') {
      // Finish the turn but skip the status write.
      console.log(JSON.stringify({ type: 'turn_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Committed abc1234.' }], stopReason: 'stop' } }));
      clearInterval(timer);
      return;
    }
    const next = file + '.builder-tmp';
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(next, JSON.stringify({ ...record, status: 'done', endedAt: new Date().toISOString() }));
    fs.renameSync(next, file);
    clearInterval(timer);
  }, 30);
  setTimeout(() => process.exit(1), 30000).unref();
`;

async function startBuilder(id: string, estimate = '2', folder = state) {
  await mkdir(folder, { recursive: true });
  const brief = path.join(folder, 'brief.md');
  const release = path.join(folder, `${id}.release`);
  await writeFile(brief, 'Offline test builder.');
  await cli('start', '--state', folder, '--run', run, '--id', id, '--slice', 'S6', '--worktree', folder,
    '--branch', `test/${id}`, '--base', 'develop', '--harness', 'pi', '--model', 'offline', '--thinking', 'off',
    '--estimate', estimate, '--brief', brief, '--log', path.join(folder, 'logs', `${id}.log`),
    '--', node, '-e', fakeBuilder, release);
  started.push({ state: folder, id });
  await vi.waitFor(() => readFile(`${release}.up`), { timeout: 8_000 });
  return async (mode: 'finish' | 'silent' = 'finish') => {
    // Whole at once: the builder looks for it all the time.
    await writeFile(`${release}.next`, mode);
    await rename(`${release}.next`, release);
  };
}

function setup() {
  const registerTool = vi.fn<Parameters<typeof activate>[0]['registerTool']>();
  const sendMessage = vi.fn();
  activate({ registerTool, sendMessage, on: (event, handler) => {
    expect(event).toBe('session_shutdown');
    shutdown = handler;
  } });
  const tool = (name: string) => {
    const definition = registerTool.mock.calls.find(([def]) => def.name === name)?.[0];
    if (!definition) throw new Error(`Missing Pi tool: ${name}`);
    return definition.execute;
  };
  const setStatus = vi.fn();
  const watch = tool('builder_watch');
  return {
    watch: (id: string, params: Parameters<typeof watch>[1]) => watch(id, params, undefined, undefined, { ui: { setStatus } }),
    unwatch: tool('builder_unwatch'), sendMessage, setStatus
  };
}

function watchChild(index: number): ChildProcess {
  const result = watchSpawn.mock.results[index];
  if (!result) throw new Error(`No watcher spawned at index ${index}`);
  return result.value;
}

function output(child: ChildProcess) {
  let text = '';
  child.stdout?.on('data', (chunk) => { text += chunk.toString(); });
  return () => text;
}

/**
 * The first look of a watcher notes the processes of each builder in its record, and a builder that writes there at the
 * same moment loses its own status. The watcher prints this once that look is over, and leaves the records alone until
 * a builder changes.
 */
async function firstLook(child: ChildProcess): Promise<void> {
  const stdout = output(child);
  await wait(() => expect(stdout()).toContain('Polling every'));
}

const wait = (assertion: () => void) => vi.waitFor(assertion, { timeout: 8_000 });
const followUp = { deliverAs: 'followUp', triggerTurn: true };

it('rejects a missing run folder and an existing run with no watchable builders', async () => {
  const { watch } = setup();
  const dir = path.join(state, 'builders', run);
  expect(() => watch('missing', { state, run })).toThrow(`Builder run folder does not exist: ${dir}`);
  await mkdir(dir, { recursive: true });
  expect(() => watch('empty', { state, run })).toThrow(`No running or live stalled builders for run ${run}.`);
  await startBuilder('pending');
  await cli('stop', '--state', state, '--run', run, '--id', 'pending');
  expect(() => watch('stopped', { state, run })).toThrow(`No running or live stalled builders for run ${run}.`);
  const file = path.join(dir, 'pending.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...record, status: 'stalled' }));
  expect(() => watch('dead stall', { state, run })).toThrow(`No running or live stalled builders for run ${run}.`);
  expect(watchSpawn).not.toHaveBeenCalled();
});

it.each([
  ['process.exitCode = 7', 'exit code 7'],
  ['console.log("ID\\tSTATE\\tELAPSED/ESTIMATE (min)\\tBRANCH\\tLOG\\ninvalid row")', 'unrecognized output'],
])('reports a watcher failure once and lets the lead re-arm afterward (%s)', async (code, reason) => {
  const { watch, sendMessage, setStatus } = setup();
  await startBuilder('pending');
  watchSpawn.mockImplementationOnce((executable) => execFile(executable, ['-e', code]));
  expect(watch('arm', { state, run }).content[0]?.text).toBe(`Watching builder run ${run}.`);
  await wait(() => expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
    customType: 'builder-wake', display: true,
    content: `Builder watcher for run ${run} stopped: ${reason}. Check \`builders.mjs status\`.`,
  }, followUp));
  expect(watchSpawn).toHaveBeenCalledTimes(1);
  expect(setStatus.mock.calls).toEqual([['vocs-builder-watch:1', `Watching builder run ${run}`], ['vocs-builder-watch:1', undefined]]);
  expect(watch('re-arm', { state, run }).content[0]?.text).toBe(`Watching builder run ${run}.`);
  expect(watchSpawn).toHaveBeenCalledTimes(2);
});

it.each(['execPath', 'PATH', 'missing'] as const)('selects Node explicitly with %s', async (source) => {
  const { watch } = setup();
  await startBuilder('pending');
  // Assert the executable at the spawn boundary without trying to run the fake Pi binary on red.
  vi.stubEnv('PATH', source === 'PATH' ? path.dirname(node) : root);
  process.execPath = source === 'execPath' ? node : path.join(root, 'pi.exe');
  const temporarySpawn = () => execFile(node, ['-e', 'console.log("all settled")']);
  try {
    watchSpawn.withImplementation(temporarySpawn, () => {
      if (source === 'missing') {
        expect(() => watch('arm', { state, run })).toThrow('Node is required for builder_watch');
        expect(watchSpawn).not.toHaveBeenCalled();
      } else {
        expect(watch('arm', { state, run }).content[0]?.text).toBe(`Watching builder run ${run}.`);
        expect(watchSpawn).toHaveBeenCalledExactlyOnceWith(node, expect.any(Array), expect.objectContaining({ windowsHide: true }));
      }
    });
  } finally {
    process.execPath = node;
    vi.unstubAllEnvs();
  }
});

it('rejects relative and mis-suffixed state paths and checks after resolving parent segments', async () => {
  const { watch } = setup();
  for (const folder of ['.vocs-code/playbooks', root, path.join(state, '..', 'other')]) {
    expect(() => watch('bad state', { state: folder, run })).toThrow('state must be an absolute .vstack-state or .vocs-code/playbooks folder path');
  }
  expect(watchSpawn).not.toHaveBeenCalled();
  await startBuilder('pending');
  const alias = `${root}${path.sep}unused${path.sep}..${path.sep}.vocs-code${path.sep}playbooks`;
  const input = process.platform === 'win32' ? alias.toUpperCase() : alias;
  expect(watch('normalized', { state: input, run }).content[0]?.text).toBe(`Watching builder run ${run}.`);
  expect(watch('original', { state, run }).content[0]?.text).toBe(`Already watching builder run ${run}.`);
  expect(watchSpawn).toHaveBeenCalledTimes(1);
});

it('watches identical run ids in separate state folders and unwatches only the requested folder', async () => {
  const { watch, unwatch, sendMessage } = setup();
  const other = path.join(root, 'other', '.vocs-code', 'playbooks');
  await startBuilder('first');
  const finish = await startBuilder('second', '2', other);
  watch('first', { state, run });
  expect(watch('second', { state: other, run }).content[0]?.text).toBe(`Watching builder run ${run}.`);
  expect(watchSpawn).toHaveBeenCalledTimes(2);
  await firstLook(watchChild(1));
  expect(unwatch('unwatch first', { state, run }).content[0]?.text).toBe(`Stopped watching builder run ${run}.`);
  await finish();
  await wait(() => expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    content: expect.stringContaining('second\tdone\t'),
  }), followUp));
}, 20_000);

it('keeps a visible watch across re-arms and clears it after the real watcher reports all settled', async () => {
  const { watch, sendMessage, setStatus } = setup();
  const first = await startBuilder('first');
  const second = await startBuilder('second');
  watch('tool-1', { state, run });
  expect(watchSpawn).toHaveBeenCalledExactlyOnceWith(process.execPath,
    [builders, 'watch', '--state', state, '--run', run], expect.anything());
  await firstLook(watchChild(0));
  await first();
  await wait(() => expect(sendMessage).toHaveBeenCalledTimes(1));
  expect(sendMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({
    content: expect.stringContaining('first\tdone\t'),
  }), followUp);
  expect(sendMessage.mock.calls[0]?.[0].content).not.toContain('second\tdone\t');
  await wait(() => expect(watchSpawn).toHaveBeenCalledTimes(2));
  expect(setStatus).toHaveBeenCalledExactlyOnceWith('vocs-builder-watch:1', `Watching builder run ${run}`);
  await second();
  await wait(() => expect(sendMessage).toHaveBeenCalledTimes(2));
  expect(sendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({
    content: expect.stringContaining('second\tdone\t'),
  }), followUp);
  expect(sendMessage.mock.calls[1]?.[0].content).not.toContain('first\tdone\t');
  expect(sendMessage.mock.calls[1]?.[0].content).not.toMatch(/\n$/);
  await wait(() => expect(watchChild(2).exitCode).toBe(0));
  // Close is delivered after exit and after stdout drains.
  await wait(() => expect(setStatus).toHaveBeenLastCalledWith('vocs-builder-watch:1', undefined));
  expect(setStatus).toHaveBeenCalledTimes(2);
  expect(watchSpawn).toHaveBeenCalledTimes(3);
  expect(sendMessage).toHaveBeenCalledTimes(2);
}, 25_000);

it.each(['shutdown', 'unwatch'] as const)('keeps one quiet watcher and kills it on %s', async (action) => {
  const { watch, unwatch, sendMessage, setStatus } = setup();
  const finish = await startBuilder('pending');
  watch('tool-1', { state, run });
  const child = watchChild(0);
  const stdout = output(child);
  watch('tool-2', { state, run });
  await wait(() => expect(stdout()).toContain('Polling every'));
  expect(child.exitCode).toBeNull();
  expect(watchSpawn).toHaveBeenCalledTimes(1);
  expect(sendMessage).not.toHaveBeenCalled();
  if (action === 'shutdown') shutdown?.();
  else unwatch('tool-3', { state, run });
  expect(setStatus.mock.calls).toEqual([['vocs-builder-watch:1', `Watching builder run ${run}`], ['vocs-builder-watch:1', undefined]]);
  await wait(() => expect(child.signalCode).toBe('SIGTERM'));
  await finish();
  expect(watchSpawn).toHaveBeenCalledTimes(1);
  expect(sendMessage).not.toHaveBeenCalled();
}, 20_000);

it('reports a builder that finished without writing its status as unreported and keeps watching the rest', async () => {
  const { watch, sendMessage } = setup();
  const quiet = await startBuilder('quiet');
  const other = await startBuilder('other');
  watch('tool-1', { state, run });
  await firstLook(watchChild(0));
  await quiet('silent');
  await wait(() => expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    content: expect.stringContaining('quiet\tunreported\t'),
  }), followUp));
  await wait(() => expect(watchSpawn).toHaveBeenCalledTimes(2));
  await other();
  await wait(() => expect(sendMessage).toHaveBeenCalledTimes(2));
  expect(sendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({
    content: expect.stringContaining('other\tdone\t'),
  }), followUp);
}, 25_000);

it('reports a stall once, silently re-arms after a quiet watch limit, and reports the eventual finish', async () => {
  const { watch, sendMessage } = setup();
  const finish = await startBuilder('slow', '0.025');
  watch('tool-1', { state, run });
  await wait(() => expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    content: expect.stringContaining('slow\tstalled\t'),
  }), followUp));
  await wait(() => expect(watchSpawn.mock.calls.length).toBeGreaterThanOrEqual(3));
  expect(sendMessage).toHaveBeenCalledTimes(1);
  await finish();
  await wait(() => expect(sendMessage).toHaveBeenCalledTimes(2));
  expect(sendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({
    content: expect.stringContaining('slow\tdone\t'),
  }), followUp);
}, 25_000);
