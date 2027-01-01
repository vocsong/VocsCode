/**
 * What one part of a conversation holds: whole items for the desktop window, the trimmed copy for
 * anyone else whatever they ask for, and edges that cut neither a turn nor a card that waits.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AnalyticsStore } from '../src/main/analytics';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessContext } from '../src/main/harness/types';
import { emptyUsage } from '../src/main/models/static-models';
import type { RuntimeResolver } from '../src/main/runtime';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import { DESKTOP_PAGE_MAX_BYTES, TOOL_OUTPUT_MAX } from '../src/shared/transcript-page';
import type { SessionEventEnvelope, TranscriptItem } from '../src/shared/types';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));

const ID = 's';
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

async function rig(items: TranscriptItem[]) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-parts-'));
  const store = new SessionStore(root);
  const pushed: SessionEventEnvelope[] = [];
  let ctx!: HarnessContext;
  vi.mocked(createAdapter).mockImplementation((_harness, context) => {
    ctx = context;
    return {
      id: 'pi', busy: true,
      start: async () => undefined, send: async () => undefined, interrupt: async () => undefined,
      setModel: async () => undefined, setEffort: async () => undefined,
      setPermissionMode: async () => undefined, dispose: async () => undefined
    };
  });
  const manager = new SessionManager({
    store,
    settings: { get: () => defaultSettings() } as SettingsStore,
    runtime: undefined as unknown as RuntimeResolver,
    analytics: { recordUserMessage: vi.fn(), touchSession: vi.fn(), recordTurn: vi.fn(), recordToolCall: vi.fn() } as unknown as AnalyticsStore,
    getSecret: async () => undefined,
    pushEvent: (env) => void pushed.push(structuredClone(env)),
    pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn()
  });
  closers.push(async () => {
    await manager.stopAll();
    await manager.flushPendingPersists();
    await store.readTranscript(ID);
    await fs.rm(root, { recursive: true, force: true });
  });
  await store.load();
  await store.upsert({
    id: ID, title: 'Parts', createdAt: 1, updatedAt: 1, cwd: root, status: 'idle', harnessRef: {},
    config: { harness: 'pi', permissionMode: 'ask', projectRoot: root }, usage: emptyUsage()
  });
  const file = path.join(store.sessionDir(ID), 'transcript.jsonl');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, items.map((item) => `${JSON.stringify(item)}\n`).join(''));
  return { manager, store, pushed, harness: () => ctx };
}

const user = (id: string, text = id): TranscriptItem => ({ id, kind: 'user', ts: 1, text });
const tool = (id: string, output = ''): TranscriptItem => ({ id, kind: 'tool', ts: 1, name: 'shell', status: 'done', output });
/** One prompt and `steps` tool calls. */
const turn = (name: string, steps: number): TranscriptItem[] => [user(name), ...Array.from({ length: steps }, (_, i) => tool(`${name}-${i}`))];
const ids = (page: { items: TranscriptItem[] }) => page.items.map((item) => item.id);

describe('a part of a conversation', () => {
  it('is whole for the desktop and trimmed for anyone else', async () => {
    const image = { mimeType: 'image/png', data: 'AAAA' };
    const heavy: TranscriptItem[] = [
      { id: 'u', kind: 'user', ts: 1, text: 'u', images: [image] },
      { id: 't', kind: 'tool', ts: 1, name: 'shell', status: 'done', output: 'x'.repeat(TOOL_OUTPUT_MAX * 3), input: { text: 'y'.repeat(50_000) } }
    ];
    const { manager } = await rig(heavy);
    expect((await manager.transcriptPage(ID, {}, true)).items).toEqual(heavy);
    // Nothing a request says makes it whole.
    const asked = await manager.transcriptPage(ID, { limit: 2000, whole: true, actor: 'desktop' } as never);
    expect(asked.items[0]).not.toHaveProperty('images', [image]);
    const [, step] = asked.items;
    expect(step?.kind === 'tool' && step.output!.length).toBeLessThan(TOOL_OUTPUT_MAX + 200);
    expect(JSON.stringify(step).length).toBeLessThan(50_000);
  });

  it('starts where a turn does, and each part joins the one after it', async () => {
    const all = [...turn('a', 150), ...turn('b', 150), ...turn('c', 150)];
    const { manager } = await rig(all);
    const newest = await manager.transcriptPage(ID, {}, true);
    expect(newest).toMatchObject({ start: 151, total: 453 });
    expect(ids(newest)[0]).toBe('b');
    const older = await manager.transcriptPage(ID, { before: 'b', end: 999 }, true);
    expect([...older.items, ...newest.items]).toEqual(all);
    // The trimmed copy keeps its exact size.
    expect((await manager.transcriptPage(ID, {})).items).toHaveLength(200);
  });

  it('gives up on a turn that is too long to hold, and on one page that is too heavy', async () => {
    const { manager } = await rig(turn('a', 1_500));
    expect((await manager.transcriptPage(ID, {}, true)).items).toHaveLength(200);
    const big = 'z'.repeat(DESKTOP_PAGE_MAX_BYTES / 4);
    const heavy = await rig([user('p'), ...Array.from({ length: 12 }, (_, i) => tool(`h${i}`, big))]);
    const page = await heavy.manager.transcriptPage(ID, {}, true);
    expect(ids(page).at(-1)).toBe('h11');
    expect(page.items.length).toBeLessThan(5);
    expect(page.start).toBe(13 - page.items.length);
  });

  it('reaches back to an approval that still waits, and marks later news of it as an update', async () => {
    const { manager, harness, pushed } = await rig(turn('old', 10));
    await manager.send(ID, { text: 'go' });
    const ctx = harness();
    void ctx.requestApproval({ kind: 'command', title: 'Run it', command: 'do' } as never);
    await vi.waitFor(() => expect(pushed.some(({ event }) => event.type === 'item.upsert' && event.item.kind === 'approval')).toBe(true));
    for (let i = 0; i < 600; i++) ctx.emit({ type: 'item.upsert', item: user(`later${i}`) });
    const page = await manager.transcriptPage(ID, {}, true);
    expect(page.items.some((item) => item.kind === 'approval')).toBe(true);
    expect(page.items.at(-1)?.id).toBe('later599');

    ctx.emit({ type: 'item.upsert', item: tool('old-3', 'done late') });
    expect(pushed.at(-1)).toMatchObject({ update: true });
    ctx.emit({ type: 'item.upsert', item: user('brand new') });
    expect(pushed.at(-1)).not.toHaveProperty('update');
  });

  it('outlines what comes before a part without its heavy content', async () => {
    const { manager } = await rig([user('a', 'q'.repeat(9_000)), tool('b', 'x'.repeat(9_000)), user('c')]);
    const outline = await manager.transcriptOutline(ID, 'c');
    expect(ids({ items: outline })).toEqual(['a', 'b']);
    expect(JSON.stringify(outline).length).toBeLessThan(5_000);
  });
});
