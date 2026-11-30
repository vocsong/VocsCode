import { execFile, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import activate from '../resources/skills/vfeature/pi/builder-wake';

const { watchSpawn } = vi.hoisted(() => ({ watchSpawn: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: watchSpawn.mockImplementation((node, args, options) =>
    actual.spawn(node, [...args, '--interval-min', '0.002'], options)) };
});

const builders = fileURLToPath(new URL('../resources/skills/vcore/scripts/builders.mjs', import.meta.url));
const cli = (...args: string[]) => promisify(execFile)(process.execPath, [builders, ...args], { timeout: 15_000 });
const run = 'feature-run';
let state: string;
let shutdown: (() => void) | undefined;
const started: string[] = [];

beforeEach(async () => {
  state = await mkdtemp(path.join(tmpdir(), 'vocs builder wake '));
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
    for (const id of started.splice(0)) await cli('stop', '--state', state, '--run', run, '--id', id);
  } finally {
    await rm(state, { recursive: true, force: true, maxRetries: 5 });
  }
});

const fakeBuilder = `
  const fs = require('node:fs');
  const file = process.env.VOCS_BUILDER_STATUS;
  const timer = setInterval(() => {
    if (!fs.existsSync(process.argv[1])) return;
    const next = file + '.builder-tmp';
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(next, JSON.stringify({ ...record, status: 'done', endedAt: new Date().toISOString() }));
    fs.renameSync(next, file);
    clearInterval(timer);
  }, 30);
  setTimeout(() => process.exit(1), 30000).unref();
`;

async function startBuilder(id: string, estimate = '2') {
  const brief = path.join(state, 'brief.md');
  const release = path.join(state, `${id}.release`);
  await writeFile(brief, 'Offline test builder.');
  await cli('start', '--state', state, '--run', run, '--id', id, '--slice', 'S6', '--worktree', state,
    '--branch', `test/${id}`, '--base', 'develop', '--harness', 'pi', '--model', 'offline', '--thinking', 'off',
    '--estimate', estimate, '--brief', brief, '--log', path.join(state, 'logs', `${id}.log`),
    '--', process.execPath, '-e', fakeBuilder, release);
  started.push(id);
  return () => writeFile(release, 'finish');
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
  return { watch: tool('builder_watch'), unwatch: tool('builder_unwatch'), sendMessage };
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

const wait = (assertion: () => void) => vi.waitFor(assertion, { timeout: 8_000 });
const followUp = { deliverAs: 'followUp', triggerTurn: true };

it('queues one follow-up per finish and stops after the real watcher reports all settled', async () => {
  const { watch, sendMessage } = setup();
  const first = await startBuilder('first');
  const second = await startBuilder('second');
  await watch('tool-1', { state, run });
  expect(watchSpawn).toHaveBeenCalledExactlyOnceWith(process.execPath,
    [builders, 'watch', '--state', state, '--run', run], expect.anything());
  await first();
  await wait(() => expect(sendMessage).toHaveBeenCalledTimes(1));
  expect(sendMessage).toHaveBeenNthCalledWith(1, expect.objectContaining({
    content: expect.stringContaining('first\tdone\t'),
  }), followUp);
  expect(sendMessage.mock.calls[0]?.[0].content).not.toContain('second\tdone\t');
  await wait(() => expect(watchSpawn).toHaveBeenCalledTimes(2));
  await second();
  await wait(() => expect(sendMessage).toHaveBeenCalledTimes(2));
  expect(sendMessage).toHaveBeenNthCalledWith(2, expect.objectContaining({
    content: expect.stringContaining('second\tdone\t'),
  }), followUp);
  expect(sendMessage.mock.calls[1]?.[0].content).not.toContain('first\tdone\t');
  expect(sendMessage.mock.calls[1]?.[0].content).not.toMatch(/\n$/);
  await wait(() => expect(watchChild(2).exitCode).toBe(0));
  // Close is delivered after exit and after stdout drains.
  await wait(() => expect(watchChild(2).stdout?.destroyed).toBe(true));
  expect(watchSpawn).toHaveBeenCalledTimes(3);
  expect(sendMessage).toHaveBeenCalledTimes(2);
}, 25_000);

it.each(['shutdown', 'unwatch'] as const)('keeps one quiet watcher and kills it on %s', async (action) => {
  const { watch, unwatch, sendMessage } = setup();
  const finish = await startBuilder('pending');
  await watch('tool-1', { state, run });
  const child = watchChild(0);
  const stdout = output(child);
  await watch('tool-2', { state, run });
  await wait(() => expect(stdout()).toContain('Polling every'));
  expect(child.exitCode).toBeNull();
  expect(watchSpawn).toHaveBeenCalledTimes(1);
  expect(sendMessage).not.toHaveBeenCalled();
  if (action === 'shutdown') shutdown?.();
  else await unwatch('tool-3', { run });
  await wait(() => expect(child.signalCode).toBe('SIGTERM'));
  await finish();
  expect(watchSpawn).toHaveBeenCalledTimes(1);
  expect(sendMessage).not.toHaveBeenCalled();
}, 20_000);

it('reports a stall once, silently re-arms after a quiet watch limit, and reports the eventual finish', async () => {
  const { watch, sendMessage } = setup();
  const finish = await startBuilder('slow', '0.025');
  await watch('tool-1', { state, run });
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
