/** The context limit through the real Claude Code and the real adapter, with a scripted model that says how large each request was. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClaudeAdapter } from '../src/main/harness/claude';
import { emptyUsage } from '../src/main/models/static-models';
import { RuntimeResolver } from '../src/main/runtime';
import { defaultSettings } from '../src/main/settings';
import type { SessionEvent, SessionMeta } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';
import { scriptedModel, type ScriptedModel } from './support/scripted-model';

const saved = { ...process.env };
let dir: string;
let model: ScriptedModel;
let size = 0;
let adapter: ClaudeAdapter;
let events: SessionEvent[];
let log: ReturnType<typeof vi.fn<(level: string, message: string) => void>>;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-context-limit-')));
  model = await scriptedModel(() => ({ text: 'ok', inputTokens: size }));
  for (const name of Object.keys(process.env)) if (/^(ANTHROPIC|CLAUDE)/.test(name)) delete process.env[name];
  Object.assign(process.env, { HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: path.join(dir, '.claude'), ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: 'scripted', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
  const settings = defaultSettings();
  const meta = { cwd: dir, usage: emptyUsage(), config: { harness: 'claude', permissionMode: 'ask', projectRoot: dir, model: { provider: 'anthropic', model: 'claude-opus-5-6' } }, harnessRef: {} } as SessionMeta;
  events = [];
  log = vi.fn();
  adapter = new ClaudeAdapter(makeTestHarnessContext({
    session: () => meta, settings: () => settings, runtime: new RuntimeResolver({ appRoot: process.cwd(), appRuntimeDir: dir, resourcesDir: dir }, () => settings),
    appInstructions: async () => 'THE-BRIEF', emit: (event) => { events.push(event); }, log, updateRef: (patch) => { Object.assign(meta.harnessRef, patch); }, updateMeta: (patch) => { Object.assign(meta, patch); }
  }));
  await adapter.start();
}, 30_000);
afterEach(async () => {
  await adapter.dispose();
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  await model.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** Each change of what it said about compacting. */
const compacting = () => events.flatMap((event) => event.type === 'compaction' ? [event.active] : []).filter((now, at, all) => now !== (all[at - 1] ?? false));
const turns = () => events.filter((event) => event.type === 'item.upsert' && event.item.kind === 'turn').length;
const compactions = () => events.filter((event) => event.type === 'item.upsert' && event.item.kind === 'info' && event.item.text.startsWith('Claude compacted')).length;
async function turn(tokens: number): Promise<void> {
  size = tokens;
  const before = turns();
  await adapter.send({ text: 'go on' });
  await vi.waitFor(() => expect(turns()).toBe(before + 1), { timeout: 20_000, interval: 20 });
}

it('is followed inside a turn, also when it is changed or cleared while the process runs', async () => {
  // Three, because Claude Code compacts nothing shorter.
  for (let i = 0; i < 3; i++) await turn(120_000);
  expect(compactions()).toBe(0);
  await adapter.setAutoCompactionWindow(100_000);
  expect(log).toHaveBeenCalledWith('info', expect.stringContaining('claude compacts at 100000 inside a turn'));
  await turn(120_000);
  expect(compactions()).toBe(1);
  expect(compacting()).toEqual([true, false]);
  await adapter.setAutoCompactionWindow(undefined);
  for (let i = 0; i < 3; i++) await turn(120_000);
  expect(compactions()).toBe(1);
  // More than the model has room for: Claude Code keeps its own, and nothing is wrong.
  await adapter.setAutoCompactionWindow(500_000);
  expect(log.mock.calls.filter(([level]) => level === 'warn')).toEqual([]);
}, 60_000);

it('compacts between turns without a turn of its own, and says when there was nothing to compact', async () => {
  expect(await adapter.compact({ quiet: true })).toBe(false);
  expect(events.filter((event) => event.type === 'item.upsert' || event.type === 'status' && event.status === 'running')).toEqual([]);
  await turn(90_000);
  await turn(90_000);
  const from = events.length;
  expect(await adapter.compact({ quiet: true })).toBe(true);
  const told = events.slice(from);
  expect(compacting()).toEqual([true, false]);
  expect(told.filter((event) => event.type === 'status' || event.type === 'item.upsert' && event.item.kind !== 'info')).toEqual([]);
  expect(told.findLast((event) => event.type === 'usage')).toMatchObject({ totals: { contextTokens: expect.any(Number) } });
  expect(adapter.busy).toBe(false);
  await turn(30_000);
  // The conversation has only its summary now. What the app gave apart from it is still there.
  expect(model.turns.findLast(({ tools }) => tools.length)?.system).toContain('THE-BRIEF');
}, 60_000);
