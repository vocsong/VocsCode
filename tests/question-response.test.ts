/** Validate before consuming a live question: rejected drafts must remain editable/retryable. */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { injectDiskFull } from './support/disk-full';
import { samplePng } from './support/sample-image';
import { SessionManager } from '../src/main/session-manager';
import { SessionStore } from '../src/main/store';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import type { AnalyticsStore } from '../src/main/analytics';
import type { RuntimeResolver } from '../src/main/runtime';
import type { ApprovalDraft } from '../src/main/harness/types';
import { createHandlerRegistry, type HandlerDeps } from '../src/main/handlers';
import type { ApprovalDecision, ApprovalRequest, ApprovalResponse, SessionEventEnvelope, SessionMeta, TranscriptItem } from '../src/shared/types';

const dirs: string[] = [];
// An answer is saved after it is delivered, so a save can still land while its folder is being removed.
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 }))); });

async function fixture(extra: Partial<ApprovalDraft> = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-question-response-')); dirs.push(dir);
  const store = new SessionStore(dir); await store.load();
  const meta: SessionMeta = { id: 's_question', title: 'Question', cwd: dir, config: { harness: 'pi', projectRoot: dir, permissionMode: 'ask' },
    createdAt: 1, updatedAt: 1, status: 'idle', harnessRef: {}, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 } };
  await store.upsert(meta);
  const events: SessionEventEnvelope[] = [];
  const manager = new SessionManager({ store, settings: { get: () => defaultSettings() } as unknown as SettingsStore,
    runtime: undefined as unknown as RuntimeResolver, analytics: {} as AnalyticsStore, getSecret: async () => undefined,
    pushEvent: (event) => events.push(event), pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn() });
  const active = { approvals: new Map(), liveItems: new Map(), dirty: new Set(), lastAssistantText: '', starting: null, models: null,
    adapter: { busy: true, id: 'pi' }, nativeChildren: new Map() };
  const access = manager as unknown as { active: Map<string, unknown>; requestApproval(id: string, request: ApprovalDraft): Promise<ApprovalDecision> };
  access.active.set(meta.id, active);
  const resolution = vi.fn();
  const pending = access.requestApproval(meta.id, { kind: 'question', title: 'Pi has a question', toolName: 'ask_user', supportsQuestionComment: true,
    maxQuestionResponseLength: 100, questions: [{ id: 'answer', question: 'Where?', allowOther: true, options: [{ label: 'staging' }] }],
    options: [{ id: 'allow', label: 'Answer', kind: 'allow' }, { id: 'deny', label: 'Skip', kind: 'deny' }], ...extra }).then((decision) => { resolution(decision); return decision; });
  const request = (events.find((entry) => entry.event.type === 'approval.request')!.event as { request: ApprovalRequest }).request;
  const registry = createHandlerRegistry({ sessions: manager, log: vi.fn() } as unknown as HandlerDeps);
  const respond = (decision: ApprovalResponse) => registry.invoke('approvals:respond', { sessionId: meta.id, requestId: request.id, decision });
  return { dir, store, manager, active, meta, request, pending, respond, resolution, events };
}

describe('live question response validation over registered IPC', () => {
  it.each([
    { label: 'empty', decision: { optionId: 'allow', answers: { answer: '   ' }, note: '   ' }, error: /Choose an option/ },
    { label: 'encoded oversized', decision: { optionId: 'allow', answers: { answer: 'staging' }, note: '"'.repeat(60) }, error: /100-character response limit/ },
    { label: 'oversized skip context', decision: { optionId: 'deny', answers: { answer: 'staging' }, note: '"'.repeat(60) }, error: /100-character response limit/ },
  ])('keeps an $label response pending until a valid retry, and persists only the accepted decision', async ({ decision, error }) => {
    const f = await fixture();
    await expect(f.respond(decision)).rejects.toThrow(error);
    expect(f.resolution).not.toHaveBeenCalled();
    expect(f.active.approvals.has(f.request.id)).toBe(true);
    expect(f.manager.get(f.meta.id)?.status).toBe('awaiting');
    expect(f.events.filter((event) => event.event.type === 'approval.resolved')).toEqual([]);
    expect(f.active.liveItems.get(f.request.id).decision).toBeUndefined();

    const accepted: ApprovalResponse = { optionId: 'allow', answers: { answer: 'staging' }, note: 'After review.' };
    await f.respond(accepted);
    expect(await f.pending).toEqual(accepted);
    expect(f.resolution).toHaveBeenCalledExactlyOnceWith(accepted);
    expect(f.active.approvals.size).toBe(0);
    expect(f.manager.get(f.meta.id)?.status).toBe('running');
    expect(f.events.filter((event) => event.event.type === 'approval.resolved')).toHaveLength(1);
    await f.respond({ optionId: 'deny', note: 'Late response' });
    expect(f.resolution).toHaveBeenCalledTimes(1);
    expect(f.events.filter((event) => event.event.type === 'approval.resolved')).toHaveLength(1);

    await vi.waitFor(async () => {
      const saved = (await f.store.readTranscript(f.meta.id)).find((item) => item.id === f.request.id) as Extract<TranscriptItem, { kind: 'approval' }>;
      expect(saved?.decision).toEqual(accepted);
    });
    const reopened = new SessionStore(f.dir); await reopened.load();
    const saved = (await reopened.readTranscript(f.meta.id)).find((item) => item.id === f.request.id) as Extract<TranscriptItem, { kind: 'approval' }>;
    expect(saved.decision).toEqual(accepted);
    expect(saved.request.maxQuestionResponseLength).toBe(100);
  });
});

describe('images on a live answer over registered IPC', () => {
  const png = samplePng();
  const image = (data: Buffer = png, name = 'shot.png', mimeType = 'image/png') => ({ name, mimeType, data: data.toString('base64') });
  const kept = (f: Awaited<ReturnType<typeof fixture>>) => fs.readdir(path.join(f.store.sessionDir(f.meta.id), 'attachments')).catch(() => []);
  const stillOpen = async (f: Awaited<ReturnType<typeof fixture>>) => {
    expect(f.resolution).not.toHaveBeenCalled();
    expect(f.active.approvals.has(f.request.id)).toBe(true);
    expect(f.active.liveItems.get(f.request.id).decision).toBeUndefined();
    expect(await kept(f), 'nothing is left behind').toEqual([]);
  };

  it('accepts an image alone, keeps it as a file, and remembers only where it is', async () => {
    const f = await fixture({ acceptsImages: true });
    await f.respond({ optionId: 'allow', answers: {}, images: [image(png, 'my/shot 100%.png')] });
    const decision = await f.pending;
    expect(decision).toEqual({ optionId: 'allow', answers: {}, images: [{ name: 'my_shot 100%.png', mimeType: 'image/png', path: expect.stringMatching(/attachments[\\/][0-9a-f-]{36}-image\.png$/) }] });
    expect(await fs.readFile(decision.images![0]!.path)).toEqual(png);
    await vi.waitFor(async () => expect((await f.store.readTranscript(f.meta.id)).some((item) => item.kind === 'approval' && item.decision)).toBe(true));
    const reopened = new SessionStore(f.dir); await reopened.load();
    const saved = (await reopened.readTranscript(f.meta.id)).find((item) => item.id === f.request.id) as Extract<TranscriptItem, { kind: 'approval' }>;
    expect(saved.decision).toEqual(decision);
    expect(JSON.stringify(saved)).not.toContain(png.toString('base64').slice(0, 40));
  });

  it('takes a large screenshot whole', async () => {
    const f = await fixture({ acceptsImages: true });
    const large = Buffer.concat([png, Buffer.alloc(9 * 1024 * 1024, 7)]);
    await f.respond({ optionId: 'allow', images: [image(large)] });
    expect((await fs.stat((await f.pending).images![0]!.path)).size).toBe(large.length);
  });

  it('goes by what the bytes are, not by the name or type they came with', async () => {
    const f = await fixture({ acceptsImages: true });
    await f.respond({ optionId: 'allow', images: [image(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]))] });
    expect((await f.pending).images).toEqual([{ name: 'shot.png', mimeType: 'image/jpeg', path: expect.stringMatching(/-image\.jpg$/) }]);
  });

  it.each([
    { label: 'a file that is no picture', images: [image(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'a.png')], error: /Only PNG, JPEG, GIF or WebP/ },
    { label: 'a reference to a file of the client’s choosing', images: [{ name: 'x', mimeType: 'image/png', path: '/etc/hosts' }], error: /Only PNG/ },
    { label: 'too many', images: Array.from({ length: 11 }, () => image()), error: /at most 10 images/ },
    { label: 'one over 10 MB', images: [image(Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)]))], error: /Invalid/ },
    { label: 'over 30 MB together', images: Array.from({ length: 4 }, () => image(Buffer.concat([png, Buffer.alloc(8 * 1024 * 1024)]))), error: /30 MB/ },
  ])('refuses $label and keeps the question open', async ({ images, error }) => {
    const f = await fixture({ acceptsImages: true, maxQuestionResponseLength: 50_000 });
    await expect(f.respond({ optionId: 'allow', answers: { answer: 'staging' }, images } as ApprovalResponse)).rejects.toThrow(error);
    await stillOpen(f);
  });

  it.each([
    { label: 'the adapter cannot deliver them', extra: {} },
    { label: 'the question is secret', extra: { acceptsImages: true, questions: [{ id: 'answer', question: 'Token?', secret: true }] } },
    { label: 'it is a permission request', extra: { acceptsImages: true, kind: 'permission' as const } },
  ])('refuses images when $label', async ({ extra }) => {
    const f = await fixture(extra);
    await expect(f.respond({ optionId: 'allow', answers: { answer: 'staging' }, images: [image()] })).rejects.toThrow(/cannot take images/);
    await stillOpen(f);
  });

  it('keeps nothing when the turn is stopped while the images are being written', async () => {
    const f = await fixture({ acceptsImages: true });
    const responding = f.respond({ optionId: 'allow', images: [image()] });
    f.active.approvals.delete(f.request.id);
    await expect(responding).rejects.toThrow(/already answered or withdrawn/);
    expect(f.resolution).not.toHaveBeenCalled();
    expect(await kept(f)).toEqual([]);
  });

  it('says so when the card was cleared away, instead of answering without the images', async () => {
    const f = await fixture({ acceptsImages: true });
    f.active.liveItems.delete(f.request.id);
    await expect(f.respond({ optionId: 'allow', answers: { answer: 'staging' }, images: [image()] })).rejects.toThrow(/card is gone/);
    expect(f.resolution).not.toHaveBeenCalled();
    expect(await kept(f)).toEqual([]);
  });

  it('says so when the question is no longer waiting, instead of taking images nobody gets', async () => {
    const f = await fixture({ acceptsImages: true });
    f.active.approvals.delete(f.request.id);
    await expect(f.respond({ optionId: 'allow', images: [image()] })).rejects.toThrow(/no longer waiting/);
    expect(f.resolution).not.toHaveBeenCalled();
    expect(await kept(f)).toEqual([]);
  });

  it('sends and keeps no images on Skip', async () => {
    const f = await fixture({ acceptsImages: true });
    await f.respond({ optionId: 'deny', note: 'Later.', images: [image()] });
    expect(await f.pending).toEqual({ optionId: 'deny', note: 'Later.' });
    expect(await kept(f)).toEqual([]);
  });

  it('stays open for a retry when an image cannot be written', async () => {
    const f = await fixture({ acceptsImages: true });
    await injectDiskFull();
    await expect(f.respond({ optionId: 'allow', images: [image()] })).rejects.toThrow('injected disk full');
    expect(f.resolution).not.toHaveBeenCalled();
    expect(f.active.approvals.has(f.request.id)).toBe(true);
    await f.respond({ optionId: 'allow', images: [image()] });
    expect((await f.pending).images).toHaveLength(1);
  });

  it('delivers one answer when two arrive while images are being written, and removes the loser’s files', async () => {
    const f = await fixture({ acceptsImages: true });
    const results = await Promise.allSettled([1, 2].map((n) => f.respond({ optionId: 'allow', answers: { answer: `${n}` }, images: [image()] })));
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(f.resolution).toHaveBeenCalledTimes(1);
    expect(await kept(f)).toHaveLength(1);
  });
});
