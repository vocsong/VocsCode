/**
 * @cursor/sdk loads on the first Cursor turn of a run, not with the app. While that load is held,
 * a permission change must still decide the options the agent is created with, and a Stop must
 * keep the agent from being created at all.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta } from '../src/shared/types';
import { defaultSettings } from '../src/main/settings';
import { emptyUsage } from '../src/main/models/static-models';
import { makeTestHarnessContext } from './support/harness-context';

type AnyRecord = Record<string, any>;

const sdk = {
  creates: [] as AnyRecord[],
  resumes: [] as AnyRecord[],
  sends: 0,
  /** How many times the adapter's module graph loaded the SDK, and whether that load is still held. */
  loads: 0,
  pending: false,
  release: () => undefined as void
};

/** A fresh module graph whose first import of @cursor/sdk waits until `sdk.release()`. */
function heldSdk(): void {
  const held = new Promise<void>((resolve) => (sdk.release = resolve));
  vi.resetModules();
  vi.doMock('@cursor/sdk', () => cursorModule(held));
}

async function cursorModule(held: Promise<void>) {
  sdk.loads++;
  sdk.pending = true;
  await held;
  sdk.pending = false;
  const agent = (agentId: string) => ({
    agentId,
    close: vi.fn(),
    send: async () => {
      sdk.sends++;
      return { id: 'r', status: 'finished', stream: async function* () {}, wait: async () => ({ status: 'finished' }), cancel: async () => undefined };
    }
  });
  return {
    Agent: {
      create: async (opts: AnyRecord) => (sdk.creates.push(opts), agent(`local-agent-${sdk.creates.length}`)),
      resume: async (_id: string, opts: AnyRecord) => (sdk.resumes.push(opts), agent(`resumed-${sdk.resumes.length}`))
    },
    Cursor: { models: { list: async () => [] } },
    AgentBusyError: class extends Error {}
  };
}

async function freshAdapter(permissionMode: SessionMeta['config']['permissionMode']) {
  heldSdk();
  const { CursorAdapter } = await import('../src/main/harness/cursor');
  const meta: SessionMeta = {
    id: 's1',
    title: 'New session',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    config: { harness: 'cursor', projectRoot: '/proj', permissionMode, model: { provider: 'cursor', model: 'composer' } },
    cwd: '/proj',
    status: 'idle',
    harnessRef: {},
    usage: emptyUsage()
  };
  const ctx = makeTestHarnessContext({
    sessionId: meta.id,
    session: () => meta,
    settings: () => defaultSettings(),
    sessionDir: '/tmp/s1',
    permissionMode: () => meta.config.permissionMode,
    effort: () => undefined,
    getApiKey: async (id) => (id === 'cursor' ? 'key-123' : undefined),
    mcpServers: async () => [],
    ownedMcpIds: () => [],
    emit: () => undefined,
    requestApproval: async () => ({ optionId: 'allow' }),
    updateRef: (patch) => Object.assign(meta.harnessRef, patch),
    updateMeta: (patch) => Object.assign(meta, patch),
    log: () => undefined,
    readJson: async () => null,
    writeJson: async () => undefined
  });
  const adapter = new CursorAdapter(ctx);
  await adapter.start();
  return { adapter, meta };
}

afterEach(() => {
  sdk.release();
  sdk.creates.length = 0;
  sdk.resumes.length = 0;
  sdk.sends = 0;
  sdk.loads = 0;
  vi.doUnmock('@cursor/sdk');
});

describe('Cursor SDK loaded on first use', () => {
  it('creates the first agent with the permission mode in force when the SDK arrives', async () => {
    const { adapter, meta } = await freshAdapter('full-auto');
    const sent = adapter.send({ text: 'one' });
    await vi.waitFor(() => expect(sdk.pending).toBe(true));
    // Switched to Plan while the SDK is still loading.
    meta.config.permissionMode = 'plan';
    await adapter.setPermissionMode('plan');
    sdk.release();
    await sent;
    await vi.waitFor(() => expect(sdk.sends).toBe(1));
    expect(sdk.creates).toHaveLength(1);
    expect(sdk.creates[0]!.mode).toBe('plan');
    expect(sdk.creates[0]!.tools).toEqual(expect.arrayContaining(['read', 'grep', 'glob']));
    for (const denied of ['shell', 'edit', 'write']) expect(sdk.creates[0]!.tools).not.toContain(denied);
    expect(sdk.loads).toBe(1);
    await adapter.dispose();
  });

  it('never starts an agent for a session stopped while the SDK loads', async () => {
    const { adapter } = await freshAdapter('full-auto');
    const sent = adapter.send({ text: 'one' });
    await vi.waitFor(() => expect(sdk.pending).toBe(true));
    await adapter.dispose();
    sdk.release();
    await expect(sent).rejects.toThrow('Cursor adapter was disposed.');
    expect(sdk.creates).toHaveLength(0);
    expect(sdk.resumes).toHaveLength(0);
    expect(sdk.sends).toBe(0);
    expect(sdk.loads).toBe(1);
  });
});
