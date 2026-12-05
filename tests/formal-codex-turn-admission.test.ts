/**
 * L3 formal check (bounded fast-check model, not exhaustive proof): a Codex app-server thread has
 * at most one outstanding `turn/start`; inputs admitted meanwhile are steered to that turn or
 * queued, and each is delivered exactly once.
 * Not covered: rejected starts, attachment preparation, multi-thread traffic, process death, and
 * rejected steers. The scripted server accepts every `turn/steer`; a deferred steer that Codex
 * rejects surfaces only as an error note and is not re-queued.
 */
import { setImmediate } from 'node:timers/promises';
import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { CodexAppServerAdapter } from '../src/main/harness/codex-app-server';
import type { HarnessContext } from '../src/main/harness/types';
import { emptyUsage } from '../src/main/models/static-models';
import { RuntimeResolver } from '../src/main/runtime';
import { defaultSettings } from '../src/main/settings';
import type { SessionMeta } from '../src/shared/types';

const threadId = 'thread-1';
const maxSteps = 24;
const actions = ['send now', 'send queue', 'send steer', 'reply', 'started', 'complete'] as const;
type Step = typeof actions[number];
const step = fc.constantFrom(...actions);

type Delivery = {
  method: 'turn/start' | 'turn/steer';
  params: { threadId: string; expectedTurnId?: string; input: { type: string; text: string }[] };
};

type Start = { id: string; reply: () => void; replied: boolean };

class ScriptedRpc {
  readonly starts: Start[] = [];
  readonly deliveries: Delivery[] = [];
  private readonly handlers = new Map<string, (params: unknown) => void>();

  request(method: string, params: Delivery['params']): Promise<unknown> {
    switch (method) {
      case 'turn/start': {
        this.deliveries.push({ method, params });
        const id = `turn-${this.starts.length + 1}`;
        return new Promise((resolve) => {
          this.starts.push({ id, reply: () => resolve({ turn: { id } }), replied: false });
        });
      }
      case 'turn/steer':
        this.deliveries.push({ method, params });
        return Promise.resolve({});
      case 'thread/start':
        return Promise.resolve({ thread: { id: threadId }, model: 'gpt-5', modelProvider: 'openai', reasoningEffort: null });
      case 'model/list':
      case 'skills/list':
        return Promise.resolve({ data: [] });
      case 'initialize':
      case 'thread/unsubscribe':
        return Promise.resolve({});
      default:
        return Promise.reject(new Error(`Unexpected RPC: ${method}`));
    }
  }

  onNotification(method: string, handler: (params: unknown) => void): void {
    this.handlers.set(method, handler);
  }

  onServerRequest(): void {}

  notify(method: 'turn/started' | 'turn/completed', id: string): void {
    const handler = this.handlers.get(method);
    if (!handler) throw new Error(`Missing handler: ${method}`);
    handler({ threadId, turn: { id, status: method === 'turn/started' ? 'inProgress' : 'completed', durationMs: 1, error: null } });
  }

  close(): Promise<void> {
    for (const start of this.starts) start.reply();
    return Promise.resolve();
  }
}

// The fake process carries its scripted transport; the adapter still performs its own handshake
// and registers the real notification handlers through the public start() entry point.
vi.mock('../src/main/harness/spawn', () => ({ spawnTool: () => new ScriptedRpc() }));
vi.mock('../src/main/harness/jsonrpc', () => ({
  JsonRpcStdioClient: function (transport: ScriptedRpc) {
    rpc = transport;
    return transport;
  }
}));
let rpc: ScriptedRpc;

function makeAdapter(onMeta: (meta: SessionMeta) => void = () => {}): CodexAppServerAdapter {
  const cwd = process.cwd();
  const settings = defaultSettings();
  settings.binaries.codex = 'fake-codex';
  const meta: SessionMeta = {
    id: 'session-1', title: 'Turn admission', createdAt: 0, updatedAt: 0,
    cwd, config: { harness: 'codex', projectRoot: cwd, permissionMode: 'auto' },
    status: 'idle', harnessRef: {}, usage: emptyUsage()
  };
  const ctx: HarnessContext = {
    sessionId: meta.id, sessionDir: cwd, session: () => meta, settings: () => settings,
    runtime: new RuntimeResolver({ appRoot: cwd, appRuntimeDir: cwd, resourcesDir: cwd }, () => settings),
    permissionMode: () => 'auto', effort: () => undefined, getApiKey: async () => undefined,
    mcpServers: async () => [], ownedMcpIds: () => [], emit: () => {}, log: () => {},
    updateRef: (patch) => { Object.assign(meta.harnessRef, patch); },
    updateMeta: (patch) => { Object.assign(meta, patch); onMeta(meta); },
    requestApproval: async () => ({ optionId: 'deny' }), readJson: async () => null, writeJson: async () => {}
  };
  return new CodexAppServerAdapter(ctx);
}

it('queues a second Send Now while the first Codex turn is starting', async () => {
  let queued: number | undefined;
  const adapter = makeAdapter((meta) => { queued = meta.queued; });
  await adapter.start();
  const transport = rpc;
  const first = adapter.send({ text: 'First', mode: 'now' });
  const second = adapter.send({ text: 'Follow-up', mode: 'now' });
  try {
    expect(queued, 'Follow-up appears in the queue before the first turn has an ID').toBe(1);
    expect(transport.starts).toHaveLength(1);
    await second;
    transport.notify('turn/started', 'turn-1');
    transport.notify('turn/completed', 'turn-1');
    expect(queued).toBe(0);
    expect(transport.deliveries.map(({ params }) => params.input[0]?.text)).toEqual(['First', 'Follow-up']);
  } finally {
    await adapter.dispose();
    await Promise.all([first, second]);
  }
});

it('L3: admits one Codex turn per thread and delivers each input exactly once', async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: maxSteps }), async (steps) => {
    const adapter = makeAdapter();
    await adapter.start();
    const transport = rpc;
    // A completion releases a wire-level start, not its reply. Record steer intent at send time,
    // even if the adapter has not learned the scripted server's turn ID yet.
    const completed = new Set<string>();
    const notifiedStarted = new Set<string>();
    const undelivered = new Map<string, string | undefined>();
    const sends: Promise<void>[] = [];
    const errors: unknown[] = [];
    const outstanding = () => transport.starts.filter(({ id }) => !completed.has(id));
    let checked = 0;

    async function run(action: Step): Promise<void> {
      const [active] = outstanding();
      switch (action) {
        case 'send now':
        case 'send queue':
        case 'send steer': {
          const text = `input-${sends.length + 1}`;
          const mode = action === 'send steer' ? 'steer' : action === 'send queue' ? 'queue' : 'now';
          undelivered.set(text, mode === 'steer' ? active?.id : undefined);
          // Do not await here: another send or notification can arrive before the start reply.
          sends.push(adapter.send({ text, mode }).catch((error) => { errors.push(error); }));
          break;
        }
        case 'reply': {
          const start = transport.starts.find(({ replied }) => !replied);
          if (start) {
            start.replied = true;
            start.reply();
          }
          break;
        }
        case 'started':
          if (active && !notifiedStarted.has(active.id)) {
            notifiedStarted.add(active.id);
            transport.notify('turn/started', active.id);
          }
          break;
        case 'complete':
          // Completion can arrive before either the started notification or the start reply.
          if (active) {
            completed.add(active.id);
            transport.notify('turn/completed', active.id);
          }
          break;
      }

      await setImmediate(); // Flush promise continuations without advancing the scripted server.
      const live = outstanding();
      const liveIds = live.map(({ id }) => id).join(', ');
      expect(live.length, `outstanding turn/start IDs after ${action}: ${liveIds}`).toBeLessThanOrEqual(1);
      expect(errors, `send errors after ${action}`).toEqual([]);
      for (const { method, params } of transport.deliveries.slice(checked)) {
        expect(params.threadId).toBe(threadId);
        expect(params.input).toHaveLength(1);
        const [input] = params.input;
        if (!input) throw new Error(`Missing ${method} input`);
        expect(input.type).toBe('text');
        const intendedTurn = undelivered.get(input.text);
        expect(undelivered.delete(input.text), `${method}: duplicate or unsolicited ${input.text}`).toBe(true);
        if (intendedTurn && completed.has(intendedTurn)) {
          expect(method, `${input.text}: ${intendedTurn} ended before delivery; input must start a later turn`).toBe('turn/start');
        } else if (method === 'turn/steer') {
          expect(intendedTurn, `${input.text}: steer requires a target at send time`).toBeDefined();
          expect(params.expectedTurnId, `${input.text}: steer must target its original turn`).toBe(intendedTurn);
          expect(live[0]?.id, `${input.text}: steer target must still be outstanding`).toBe(intendedTurn);
        } else if (intendedTurn) {
          throw new Error(`${input.text}: cannot start a follow-up while ${intendedTurn} is outstanding`);
        }
      }
      checked = transport.deliveries.length;
    }

    try {
      for (const action of steps) await run(action);
      // Give every queued input a chance to drain, with no new inputs. A dropped input cannot
      // pass by remaining indefinitely in the model's undelivered set.
      for (let i = 0; i < sends.length && outstanding().length; i++) {
        await run('started');
        await run('reply');
        await run('complete');
      }
      while (transport.starts.some(({ replied }) => !replied)) await run('reply');
      expect(outstanding()).toEqual([]);
      expect([...undelivered.keys()], 'inputs not delivered after draining').toEqual([]);
    } finally {
      await adapter.dispose();
      await Promise.all(sends);
    }
  }), {
    numRuns: 256,
    seed: process.env.CI ? 20261201 : undefined,
    // A notification reveals the turn ID before its reply; steering and queueing both occur
    // before completion, and the completion drains the queue while that first reply is pending.
    examples: [[['send now', 'started', 'send steer', 'send queue', 'complete', 'reply', 'started', 'reply', 'complete']]]
  });
}, 15_000);
