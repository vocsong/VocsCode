/**
 * L3 formal check (bounded fast-check model, not exhaustive proof): a live transcript snapshot
 * followed by only the events above its sequence floor gives the same transcript as replaying
 * every event from the start.
 * Not covered: the remote transport, edit-and-resend, transcript clear, runtime replacement, and
 * durable reload after a full restart (a reply can still appear after a note persisted before the
 * reply's first checkpoint once the in-memory order is gone). Generated cases do not cross the
 * checkpoint interval.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import type { AnalyticsStore } from '../src/main/analytics';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessContext } from '../src/main/harness/types';
import { emptyUsage } from '../src/main/models/static-models';
import type { RuntimeResolver } from '../src/main/runtime';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import type { SessionEvent, SessionEventEnvelope, TranscriptItem } from '../src/shared/types';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

// Remote messages cross a JSON boundary, including the omission of undefined fields.
function transport<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

function captureHarness(): () => HarnessContext {
  let ctx!: HarnessContext;
  vi.mocked(createAdapter).mockImplementation((_harness, context) => {
    ctx = context;
    return {
      id: 'native', busy: true,
      start: async () => undefined, send: async () => undefined, interrupt: async () => undefined,
      setModel: async () => undefined, setEffort: async () => undefined,
      setPermissionMode: async () => undefined, dispose: async () => undefined,
    };
  });
  return () => ctx;
}

it('keeps a streaming reply ahead of a later note in live snapshots', async () => {
  const id = 's';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-snapshot-order-'));
  const store = new SessionStore(root);
  const harness = captureHarness();
  const firstUpserts = new Set<string>();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1);
  const manager = new SessionManager({
    store,
    settings: { get: () => defaultSettings() } as SettingsStore,
    runtime: undefined as unknown as RuntimeResolver,
    analytics: { recordUserMessage: vi.fn(), touchSession: vi.fn(), recordTurn: vi.fn() } as unknown as AnalyticsStore,
    getSecret: async () => undefined,
    pushEvent: ({ event }) => { if (event.type === 'item.upsert') firstUpserts.add(event.item.id); },
    pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn(),
  });
  try {
    await store.load();
    await store.upsert({
      id, title: 'Snapshot order', createdAt: 1, updatedAt: 1, cwd: root, status: 'idle', harnessRef: {},
      config: { harness: 'native', permissionMode: 'ask', projectRoot: root }, usage: emptyUsage(),
    });
    await manager.send(id, { text: 'go' });
    const ctx = harness();
    ctx.emit({ type: 'item.upsert', item: { id: 'A', kind: 'assistant', ts: 1, text: 'start', streaming: true } });
    ctx.emit({ type: 'item.upsert', item: { id: 'N', kind: 'info', ts: 1, level: 'info', text: 'note' } });
    const snapshot = await manager.transcriptSnapshot(id);
    expect([...firstUpserts].slice(-2)).toEqual(['A', 'N']);
    expect(snapshot.items.map((item) => item.id), 'before the first checkpoint').toEqual([...firstUpserts]);

    clock.mockReturnValue(3_001);
    ctx.emit({ type: 'item.delta', id: 'A', textDelta: ' middle' }); // Triggers the first checkpoint.
    expect((await store.readTranscript(id)).slice(-2).map((item) => item.id), 'disk follows first publication').toEqual(['A', 'N']);
    ctx.emit({ type: 'item.upsert', item: { id: 'A', kind: 'assistant', ts: 1, text: 'start middle end', streaming: false } });
    ctx.emit({ type: 'item.upsert', item: { id: 'T', kind: 'turn', ts: 3_001, status: 'completed' } });
    const settled = await manager.transcriptSnapshot(id);
    expect(settled.items.map((item) => item.id), 'after checkpoint and final upsert').toEqual([...firstUpserts]);
    const reopened = new SessionStore(root);
    await reopened.load();
    expect(await reopened.readTranscript(id)).toEqual(settled.items);
  } finally {
    clock.mockRestore();
    try {
      await manager.stopAll();
      await manager.flushPendingPersists();
      await store.readTranscript(id);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

it('keeps a non-fatal error card after the prompt and reply that preceded it', async () => {
  const id = 's';
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-snapshot-error-'));
  const store = new SessionStore(root);
  const harness = captureHarness();
  const manager = new SessionManager({
    store,
    settings: { get: () => defaultSettings() } as SettingsStore,
    runtime: undefined as unknown as RuntimeResolver,
    analytics: { recordUserMessage: vi.fn(), touchSession: vi.fn() } as unknown as AnalyticsStore,
    getSecret: async () => undefined,
    pushEvent: vi.fn(), pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn(),
  });
  try {
    await store.load();
    await store.upsert({
      id, title: 'Error order', createdAt: 1, updatedAt: 1, cwd: root, status: 'idle', harnessRef: {},
      config: { harness: 'native', permissionMode: 'ask', projectRoot: root }, usage: emptyUsage(),
    });
    await manager.send(id, { text: 'go' });
    harness().emit({ type: 'item.upsert', item: { id: 'A', kind: 'assistant', ts: 1, text: 'reply', streaming: false } });
    harness().emit({ type: 'error', message: 'boom', fatal: false });
    const replay = await store.readTranscript(id);
    expect(replay).toMatchObject([
      { kind: 'user', text: 'go' },
      { kind: 'assistant', id: 'A', text: 'reply' },
      { kind: 'info', level: 'error', text: 'boom' },
    ]);
    expect((await manager.transcriptSnapshot(id)).items.map((item) => item.id), 'error card order').toEqual(replay.map((item) => item.id));
  } finally {
    try {
      await manager.stopAll();
      await manager.flushPendingPersists();
      await store.readTranscript(id);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

it('L3: a transcript snapshot plus its event suffix equals replay from the start', async () => {
  const id = 's';
  const frames: FrameRequestCallback[] = [];
  const flushFrame = () => {
    for (const frame of frames.splice(0)) frame(0);
  };
  const invoke = vi.fn();
  vi.stubGlobal('window', { harness: { platform: 'win32', invoke, on: vi.fn() } });
  vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => frames.push(frame));
  // Model the intra-stream window, without crossing the periodic checkpoint interval.
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1);
  try {
    const { useStore, configureStore } = await import('../src/renderer/src/store');
    configureStore({ pagedTranscripts: true });
    const renderer = useStore.getState;
    const step = fc.constantFrom(
      'open A', 'open B', 'delta A', 'delta B', 'finish A', 'finish B', 'note', 'turn', 'error', 'request', 'capture', 'deliver',
    );
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-formal-snapshot-'));
      const store = new SessionStore(root);
      const harness = captureHarness();
      useStore.setState(useStore.getInitialState(), true);
      let prompt: TranscriptItem | undefined;
      let errorCardId: string | undefined;
      const manager = new SessionManager({
        store,
        settings: { get: () => defaultSettings() } as SettingsStore,
        runtime: undefined as unknown as RuntimeResolver,
        analytics: { recordUserMessage: vi.fn(), touchSession: vi.fn(), recordTurn: vi.fn() } as unknown as AnalyticsStore,
        getSecret: async () => undefined,
        pushEvent: (env: SessionEventEnvelope) => {
          // Model the transport boundary: published items are values, not mutable manager objects.
          const wire = transport(env);
          if (wire.event.type === 'item.upsert') {
            const { item } = wire.event;
            if (item.kind === 'user') prompt = item;
            if (item.kind === 'info' && item.level === 'error') errorCardId = item.id;
          }
          renderer().applyEvent(wire);
        },
        pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn(),
      });

      // Let the disk read really complete, then pause its result before the manager overlays live
      // items. Separately pause delivery after the manager has captured the items and floor.
      let pending: {
        disk: ReturnType<typeof gate>;
        wire: ReturnType<typeof gate>;
        load: Promise<void>;
        captured: boolean;
      } | undefined;
      const readTranscript = store.readTranscript.bind(store);
      const transcriptRead = vi.spyOn(store, 'readTranscript');
      let snapshot: ReturnType<typeof manager.transcriptSnapshot> | undefined;
      const capture = async () => {
        if (!pending || pending.captured) return;
        pending.disk.open();
        await snapshot;
        pending.captured = true;
      };
      const deliver = async () => {
        if (!pending) return;
        await capture();
        pending.wire.open();
        await pending.load;
        pending = undefined;
        expect(renderer().transcriptErrors).toEqual({});
      };

      try {
        await store.load();
        await store.upsert({
          id, title: 'Snapshot floor', createdAt: 1, updatedAt: 1, cwd: root, status: 'idle', harnessRef: {},
          config: { harness: 'native', permissionMode: 'ask', projectRoot: root }, usage: emptyUsage(),
        });
        await manager.send(id, { text: 'go' });
        expect(prompt).toMatchObject({ kind: 'user', text: 'go' });
        // Independent replay: preserve first appearance and replace/append content as scripted.
        // Only the host-generated prompt and error card identities come from the stream (plus the
        // prompt's host metadata); error content and all item order come from the script.
        const model: TranscriptItem[] = [prompt!];
        let beforeRequest = model.slice();
        const check = (label: string) => {
          flushFrame();
          expect(renderer().transcripts[id], label).toEqual(pending ? beforeRequest : model);
        };
        check('before commands');
        for (const [index, action] of steps.entries()) {
          if (action === 'request' && !pending) {
            beforeRequest = model.slice();
            const disk = gate();
            const wire = gate();
            const diskRead: { result?: Promise<TranscriptItem[]> } = {};
            transcriptRead.mockImplementationOnce(async (...args) => {
              diskRead.result = readTranscript(...args);
              const items = await diskRead.result;
              await disk.promise;
              return items;
            });
            snapshot = undefined;
            invoke.mockImplementationOnce(async (channel: string, request: { id: string }) => {
              expect(channel).toBe('sessions:transcriptPage');
              snapshot = manager.transcriptSnapshot(request.id);
              const result = await snapshot;
              await wire.promise;
              return transport({ ...result, start: 0, total: result.items.length });
            });
            pending = { disk, wire, load: renderer().loadTranscript(id, true), captured: false };
            await Promise.resolve();
            expect(diskRead.result, 'the paged load must start a real disk read').toBeDefined();
            await diskRead.result;
          } else if (action === 'capture') {
            await capture();
          } else if (action === 'deliver') {
            await deliver();
          } else if (action !== 'request') {
            const target = action.endsWith('A') ? 'A' : 'B';
            const idx = model.findIndex((item) => item.id === target);
            const token = `[${index}]`;
            let event: SessionEvent | undefined;
            if (action === 'note') {
              const item = { id: `note-${index}`, kind: 'info', level: 'info', text: token, ts: index + 2 } as const;
              model.push(item);
              event = { type: 'item.upsert', item };
            } else if (action === 'turn') {
              const item = { id: `turn-${index}`, kind: 'turn', status: 'completed', ts: index + 2 } as const;
              model.push(item);
              event = { type: 'item.upsert', item };
            } else if (action === 'error') {
              errorCardId = undefined;
              harness().emit({ type: 'error', fatal: false, message: token });
              expect(errorCardId, 'the error card must be replayable as an upsert').toBeDefined();
              model.push({ id: errorCardId!, kind: 'info', level: 'error', text: token, ts: 1 });
            } else if (action.startsWith('open') || action.startsWith('finish')) {
              const item = { id: target, kind: 'assistant', text: token, streaming: action.startsWith('open'), ts: index + 2 } as const;
              if (idx < 0) model.push(item);
              else model[idx] = item;
              event = { type: 'item.upsert', item };
            } else {
              const item = model[idx];
              if (item?.kind === 'assistant') {
                model[idx] = { ...item, text: item.text + token };
                event = { type: 'item.delta', id: target, textDelta: token };
              }
            }
            if (event) harness().emit(structuredClone(event));
          }
          check(`after step ${index}: ${action}`);
        }
        await deliver();
        check('after delivering any remaining snapshot');
      } finally {
        pending?.disk.open();
        pending?.wire.open();
        await pending?.load;
        flushFrame();
        try {
          await manager.stopAll();
          await manager.flushPendingPersists();
          await readTranscript(id); // Drain queued appends before removing the temp store.
        } finally {
          transcriptRead.mockRestore();
          await fs.rm(root, { recursive: true, force: true });
        }
      }
    }), {
      numRuns: 64,
      seed: process.env.CI ? 20261201 : undefined,
      examples: [
        [['open A', 'request', 'delta A', 'capture', 'delta A', 'deliver', 'delta A']],
        [['open A', 'request', 'error', 'capture', 'finish A', 'error', 'deliver', 'turn']],
      ],
    });
  } finally {
    clock.mockRestore();
    vi.unstubAllGlobals();
  }
}, 15_000);
