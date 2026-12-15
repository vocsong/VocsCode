/**
 * Real Pi 0.85.1 RPC + the production adapter + the bundled subagents extension, offline scripted
 * provider: the desktop's Steer and Stop reach one running child, are confirmed by that child, and
 * never become a parent message, a second parent turn or an interrupt.
 *
 * Opt-in: `VOCS_CODE_PI_INTEGRATION=1`. A selected but missing runtime fails, never skips.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiAdapter } from '../src/main/harness/pi';
import { makeTestHarnessContext } from './support/harness-context';
import { LineSplitter, deferred } from '../src/main/util/async';
import type { SessionEvent, SessionMeta } from '../src/shared/types';
import { emptyUsage } from '../src/main/models/static-models';
import { defaultSettings } from '../src/main/settings';
import { PiOfflineRunner, type PiEvent } from './pi-offline-runner';

const enabled = process.env.VOCS_CODE_PI_INTEGRATION === '1';
const roots: string[] = [];
const runners: PiOfflineRunner[] = [];
afterEach(async () => {
  await Promise.all(runners.splice(0).map((runner) => runner.close()));
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })));
});
const calls = (...list: { id: string; name: string; arguments: Record<string, unknown> }[]) => JSON.stringify({ calls: list });
const textOf = (event: PiEvent) => (event.result?.content ?? []).map((part: PiEvent) => part.text ?? '').join('\n');
const APPROVAL = 'VCODE_APPROVAL::';

async function fixture(options: { clashingExtension?: boolean } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-pi-subagent-control-'));
  roots.push(root);
  const cwd = path.join(root, 'workspace'), agentDir = path.join(root, 'agent');
  await fs.mkdir(cwd);
  await fs.mkdir(agentDir);
  await fs.writeFile(path.join(agentDir, 'settings.json'), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
  const clash = path.join(root, 'clashing-control.mjs');
  if (options.clashingExtension) await fs.writeFile(clash, "export default (pi) => pi.registerCommand('vocs-subagent-control', { description: 'Same name, other extension', handler: async () => {} });\n");
  // Approvals go to the production adapter below, which holds the child's tool until released.
  const runner = new PiOfflineRunner({ cwd, agentDir, mode: 'ask', choice: () => undefined, ...(options.clashingExtension ? { extraArgs: ['--no-session', '-e', clash] } : {}) });
  runners.push(runner);
  await runner.ready();
  const announced = runner.events.some((event) => event.type === 'extension_ui_request' && event.message?.startsWith('VCODE_PI_READY::') &&
    JSON.parse(event.message.slice('VCODE_PI_READY::'.length)).capability === 'subagent-control');
  const events: SessionEvent[] = [];
  const approvals: { release: (optionId: string) => void }[] = [];
  const meta = { id: 'subagent-control', config: { harness: 'pi', permissionMode: 'ask' }, usage: emptyUsage(), cwd, harnessRef: {} } as SessionMeta;
  const ctx = makeTestHarnessContext({
    settings: defaultSettings,
    session: () => meta, permissionMode: () => 'ask', emit: (event: SessionEvent) => events.push(event),
    updateMeta: (patch: Partial<SessionMeta>) => Object.assign(meta, patch), updateRef: () => {}, log: () => {},
    requestApproval: async () => {
      const decision = deferred<string>();
      approvals.push({ release: decision.resolve });
      return { optionId: await decision.promise };
    },
  });
  const adapter = new PiAdapter(ctx);
  // Startup is exercised by PiOfflineRunner; everything after admission is the production writer,
  // parser, extension-notification routing and normalized event path.
  const priv = adapter as unknown as { child: unknown; nextId: number; extensionNonce: string; extensionCapabilities: Set<string>; handleLine(line: string): void };
  priv.child = runner.child;
  priv.nextId = 10000; // runner requests and adapter requests must not share correlation ids.
  priv.extensionNonce = 'offline-process';
  priv.extensionCapabilities = new Set(['approvals', 'tools', 'subagents', ...(announced ? ['subagent-control'] : [])]);
  const splitter = new LineSplitter((line) => priv.handleLine(line));
  runner.child.stdout!.on('data', (data: Buffer) => splitter.push(data));
  return { adapter, runner, events, approvals, announced };
}

/** Starts a parent turn whose foreground child is held at its first tool approval; returns its run id. */
async function heldChild(f: Awaited<ReturnType<typeof fixture>>, from: number) {
  const childPrompt = calls({ id: 'c1', name: 'bash', arguments: { command: 'echo child-tool' } });
  await f.adapter.send({ text: calls({ id: 's1', name: 'subagent', arguments: { description: 'Hold one tool', prompt: childPrompt } }) });
  const approval = await f.runner.waitFor((event) => event.type === 'extension_ui_request' && event.title?.startsWith(APPROVAL), from);
  await vi.waitFor(() => expect(f.approvals).toHaveLength(1));
  return String(JSON.parse(approval.title.slice(APPROVAL.length)).runId);
}

describe.skipIf(!enabled)('real Pi desktop subagent controls', () => {
  it('steers the running child, confirmed by the child, inside the one parent turn', async () => {
    const f = await fixture();
    expect(f.announced).toBe(true);
    const from = f.runner.events.length;
    const runId = await heldChild(f, from);
    expect(f.adapter.busy).toBe(true);

    await expect(f.adapter.controlSubagent('agent_missing', 'steer', 'PI_CONTROL_TEST:lost')).rejects.toThrow('Subagent is no longer running.');
    await f.adapter.controlSubagent(runId, 'steer', 'PI_CONTROL_TEST:focus on verification');

    f.approvals[0]!.release('deny');
    await f.runner.waitFor((event) => event.type === 'agent_settled', from);
    await vi.waitFor(() => expect(f.adapter.busy).toBe(false), { timeout: 10_000 });
    const [ended] = f.runner.events.slice(from).filter((event) => event.type === 'tool_execution_end' && event.toolName === 'subagent');
    expect(ended?.result?.details).toMatchObject({ status: 'completed', runId });
    expect(textOf(ended!)).toContain('STEER_SEEN:focus on verification');
    expect(textOf(ended!)).not.toContain('STEER_SEEN:lost');
    expect(f.runner.events.slice(from).filter((event) => event.type === 'agent_start')).toHaveLength(1);
    const parentUsers = (await f.runner.request('get_messages')).messages.filter((message: PiEvent) => message.role === 'user');
    expect(parentUsers).toHaveLength(1);
    expect(f.events.filter((event) => event.type === 'item.upsert' && event.item.kind === 'turn').map((event) => (event as { item: { status?: string } }).item.status)).not.toContain('interrupted');
  });

  it('stops the running child without interrupting the parent, and refuses a second stop', async () => {
    const f = await fixture();
    const from = f.runner.events.length;
    const runId = await heldChild(f, from);

    await f.adapter.controlSubagent(runId, 'stop');
    f.approvals[0]!.release('deny');
    await f.runner.waitFor((event) => event.type === 'agent_settled', from);
    await vi.waitFor(() => expect(f.adapter.busy).toBe(false), { timeout: 10_000 });
    const [ended] = f.runner.events.slice(from).filter((event) => event.type === 'tool_execution_end' && event.toolName === 'subagent');
    expect(ended?.result?.details).toMatchObject({ status: 'stopped', runId });
    expect(f.runner.events.slice(from).filter((event) => event.type === 'agent_start')).toHaveLength(1);
    await expect(f.adapter.controlSubagent(runId, 'stop')).rejects.toThrow('Subagent is no longer running.');
  });

  it('refuses, without prompting the parent, when another extension claims the same command name', async () => {
    const f = await fixture({ clashingExtension: true });
    expect(f.announced).toBe(true);
    const from = f.runner.events.length;
    const runId = await heldChild(f, from);
    await expect(f.adapter.controlSubagent(runId, 'steer', 'PI_CONTROL_TEST:leak')).rejects.toThrow('another Pi extension also registers');
    f.approvals[0]!.release('deny');
    await f.runner.waitFor((event) => event.type === 'agent_settled', from);
    await vi.waitFor(() => expect(f.adapter.busy).toBe(false), { timeout: 10_000 });
    const parentUsers = (await f.runner.request('get_messages')).messages.filter((message: PiEvent) => message.role === 'user');
    expect(parentUsers).toHaveLength(1);
    expect(JSON.stringify(parentUsers)).not.toContain('offline-process');
    expect(f.runner.events.slice(from).filter((event) => event.type === 'agent_start')).toHaveLength(1);
  });
});
