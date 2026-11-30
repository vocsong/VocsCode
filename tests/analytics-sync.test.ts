/** The desktop's analytics uploader (src/main/remote/analytics-sync.ts) against the real relay routes:
 *  what it sends, what it skips, and that the owner reads back exactly the desktop's snapshot. */
import { describe, expect, it, vi } from 'vitest';
import { FixedWindowLimiter } from '../relay/src/rate';
import { handleHttp, type RouteContext } from '../relay/src/routes';
import { clearAnalytics } from '../relay/src/analytics';
import { ANALYTICS_HEARTBEAT_MS, AnalyticsSync } from '../src/main/remote/analytics-sync';
import { assembleSnapshot, buildAnalyticsSnapshot, type AnalyticsSnapshot } from '../src/shared/analytics/snapshot';
import type { PullRequestRecord } from '../src/shared/analytics/pull-requests';
import { gunzipText } from '../src/shared/analytics/snapshot-codec';
import type { AnalyticsHost, AnalyticsPartBody } from '../src/shared/analytics/snapshot-wire';
import { emptyCounters } from '../src/shared/usage-rollup';
import type { UsageDay, UsageSessionRecord } from '../src/shared/types';
import { memStore } from './fake-relay';
import { testDevice } from './support/relay-auth';

const T = 1_700_000_000_000;
const OWNER = { authorization: 'Bearer enroll-secret' };

function day(cost: number): UsageDay {
  return { ...emptyCounters(), costUsd: cost, turns: 1 };
}

function session(id: string, createdAt: number): UsageSessionRecord {
  return { id, title: `Title ${id}`, harness: 'claude', projectRoot: 'G:\\Work\\funCentral', createdAt, updatedAt: createdAt, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 1, turns: 1 }, toolCalls: 0 };
}

// Frozen production checkPartId from before PR parts; do not use the current shared regex.
const LEGACY_PART_ID = /^(?:(?:days|sessions)\.\d{4}-\d{2}|tools|reports)$/;
const LEGACY_MANIFEST_BYTES = 16 * 1024;
const pull: PullRequestRecord = {
  repo: 'example/project', number: 1, url: 'https://github.com/example/project/pull/1', title: 'Feature',
  state: 'open', isDraft: false, createdAt: Date.UTC(2026, 10, 2), updatedAt: Date.UTC(2026, 10, 2),
  additions: 12, deletions: 3, reviewDecision: 'none', checks: 'running'
};

async function setup() {
  const store = memStore();
  const ctx = (): RouteContext => ({ store, accountId: 'a', enrollToken: 'enroll-secret', now: T, ip: '203.0.113.7', rate: new FixedWindowLimiter(() => T), accountAuthenticated: true, sockets: () => [] });
  const host = await testDevice(store, 'host', { name: 'Vocs PC', now: T });
  const sent: string[] = [];
  let connected = true;
  let legacy = false;
  const refused: string[] = [];
  const legacyManifestBytes: number[] = [];
  const request = async (path: string, init: RequestInit = {}): Promise<Response | null> => {
    if (!connected) return null;
    sent.push(`${init.method ?? 'GET'} ${path.split('?')[0]}`);
    const url = new URL(`https://relay.example${path.replace(/^\/v1/, '')}${path.includes('?') ? '&' : '?'}device=${host.deviceId}`);
    if (legacy && init.method === 'PUT') {
      // The old edge checks the body size before the relay can validate part ids.
      if (url.pathname === '/analytics/manifest') {
        const bytes = Buffer.byteLength(String(init.body));
        legacyManifestBytes.push(bytes);
        if (bytes > LEGACY_MANIFEST_BYTES) return Response.json({ error: 'too large' }, { status: 413 });
      }
      const ids = url.pathname === '/analytics/part' ? [url.searchParams.get('id') ?? ''] :
        (JSON.parse(String(init.body)) as { parts: { id: string }[] }).parts.map((p) => p.id);
      if (ids.some((id) => !LEGACY_PART_ID.test(id))) {
        refused.push(url.pathname);
        return Response.json({ error: 'invalid' }, { status: 400 });
      }
    }
    return handleHttp(new Request(url, { ...init, headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${host.access}` } }), ctx());
  };
  const data = {
    days: { '2026-10-30': day(1), '2026-11-02': day(2) } as Record<string, UsageDay>,
    sessions: [session('s1', Date.UTC(2026, 9, 30)), session('s2', Date.UTC(2026, 10, 2))],
    pullRequests: [] as PullRequestRecord[]
  };
  const snapshot = (): AnalyticsSnapshot =>
    buildAnalyticsSnapshot({ ...data, tools: {}, modelTools: {}, harnessTools: {}, harnessModelTools: {}, reports: {} }, { generatedAt: T, appVersion: '0.10.1', platform: 'win32' });
  let sharing = true;
  const log = vi.fn();
  const sync = (): AnalyticsSync => new AnalyticsSync({ snapshot, request, sharing: () => sharing, log });

  const ownerView = async (): Promise<AnalyticsHost> => {
    const res = await handleHttp(new Request('https://relay.example/owner/analytics', { headers: OWNER }), ctx());
    return ((await res.json()) as { hosts: AnalyticsHost[] }).hosts[0];
  };
  const ownerSnapshot = async (): Promise<AnalyticsSnapshot> => {
    const { manifest } = await ownerView();
    const texts = new Map<string, string>();
    for (const p of manifest!.parts) {
      const res = await handleHttp(new Request(`https://relay.example/owner/analytics/part?host=${host.deviceId}&id=${p.id}`, { headers: OWNER }), ctx());
      const body = (await res.json()) as AnalyticsPartBody;
      texts.set(p.id, await gunzipText(Buffer.from(body.data, 'base64')));
    }
    return assembleSnapshot(manifest!, texts);
  };
  return {
    store,
    host,
    sent,
    data,
    snapshot,
    sync,
    ownerView,
    ownerSnapshot,
    refused,
    legacyManifestBytes,
    log,
    useLegacyRelay: () => { legacy = true; },
    setSharing: (on: boolean) => (sharing = on),
    setConnected: (on: boolean) => (connected = on)
  };
}

describe('analytics uploader', () => {
  it('calls the local refresh on the hourly heartbeat even with sharing disabled', async () => {
    const onHeartbeat = vi.fn();
    const request = vi.fn(async () => null);
    const snapshot = () => { throw new Error('must not build a snapshot when sharing is off'); };
    vi.useFakeTimers();
    const sync = new AnalyticsSync({ snapshot, request, sharing: () => false, onHeartbeat, log: () => undefined });
    try {
      sync.start();
      await vi.advanceTimersByTimeAsync(ANALYTICS_HEARTBEAT_MS - 1);
      expect(onHeartbeat).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(onHeartbeat).toHaveBeenCalledTimes(1);
      expect(request.mock.calls).toEqual([
        ['/v1/analytics', { method: 'DELETE' }],
        ['/v1/analytics', { method: 'DELETE' }]
      ]);
      sync.stop();
      await vi.advanceTimersByTimeAsync(ANALYTICS_HEARTBEAT_MS);
      expect(onHeartbeat).toHaveBeenCalledTimes(1);
    } finally {
      sync.stop();
      vi.useRealTimers();
    }
  });

  it('uploads every part, then the manifest, and the owner reads back the same snapshot', async () => {
    const t = await setup();
    expect(await t.sync().sync()).toBe('uploaded');
    expect(t.sent).toEqual([
      'GET /v1/analytics',
      'PUT /v1/analytics/part',
      'PUT /v1/analytics/part',
      'PUT /v1/analytics/part',
      'PUT /v1/analytics/part',
      'PUT /v1/analytics/part',
      'PUT /v1/analytics/part',
      'PUT /v1/analytics/manifest'
    ]);
    expect(await t.ownerSnapshot()).toEqual(t.snapshot());
    expect(JSON.stringify(await t.ownerSnapshot())).not.toContain('G:\\\\Work');
  });

  it('resends only what changed, and still commits the manifest as a heartbeat', async () => {
    const t = await setup();
    const sync = t.sync();
    await sync.sync();
    t.sent.length = 0;
    expect(await sync.sync()).toBe('uploaded');
    expect(t.sent).toEqual(['PUT /v1/analytics/manifest']);

    t.sent.length = 0;
    t.data.days['2026-11-02'] = day(5);
    await sync.sync();
    expect(t.sent).toEqual(['PUT /v1/analytics/part', 'PUT /v1/analytics/manifest']);
    expect((await t.ownerSnapshot()).days['2026-11-02'].costUsd).toBe(5);
  });

  it.each(['part', 'manifest'] as const)('keeps syncing when the old relay rejects a PR %s, without probing again after reconnect', async (refusal) => {
    const t = await setup();
    const sync = t.sync();
    // When PR parts are already present (e.g. after a relay rollback), only the manifest is sent.
    if (refusal === 'manifest') t.data.pullRequests.push(pull);
    expect(await sync.sync()).toBe('uploaded');
    if (refusal === 'part') t.data.pullRequests.push(pull);
    t.useLegacyRelay();
    t.data.days['2026-11-02'] = day(11);
    expect(await sync.sync()).toBe('uploaded');
    expect(t.refused).toEqual([`/analytics/${refusal}`]);
    expect(t.log).toHaveBeenCalledWith('warn', expect.stringContaining(`${refusal} rejected as invalid (400)`));
    const degraded = await t.ownerSnapshot();
    expect(degraded.days['2026-11-02'].costUsd).toBe(11);
    expect(degraded).toHaveProperty('pullRequests', []);
    expect((await t.ownerView()).manifest?.parts.map((p) => p.id)).toEqual([
      'days.2026-10', 'days.2026-11', 'sessions.2026-10', 'sessions.2026-11', 'tools', 'reports'
    ]);
    expect(t.data.pullRequests).toEqual([pull]);

    sync.connected();
    sync.stop();
    t.data.pullRequests.push({ ...pull, number: 2, url: `${pull.url}0` });
    t.sent.length = 0;
    expect(await sync.sync()).toBe('uploaded');
    expect(t.sent).toEqual(['GET /v1/analytics', 'PUT /v1/analytics/manifest']);
    expect(t.refused).toHaveLength(1);
  });

  it('keeps syncing when PR refs alone push the manifest over the old relay cap', async () => {
    const t = await setup();
    const sync = t.sync();
    for (let i = 0; i < 60; i++) {
      const createdAt = Date.UTC(2021, i, 1);
      t.data.days[new Date(createdAt).toISOString().slice(0, 10)] = day(1);
      t.data.sessions.push(session(`history-${i}`, createdAt));
      t.data.pullRequests.push({ ...pull, number: i + 1, url: `https://github.com/example/project/pull/${i + 1}`, createdAt, updatedAt: createdAt });
    }
    t.data.sessions.sort((a, b) => a.createdAt - b.createdAt);
    // After a relay rollback, the parts are already uploaded so the manifest hits the cap first.
    expect(await sync.sync()).toBe('uploaded');
    t.useLegacyRelay();
    t.sent.length = 0;

    const outcome = await sync.sync();
    expect(t.legacyManifestBytes[0]).toBeGreaterThan(LEGACY_MANIFEST_BYTES);
    expect(outcome).toBe('uploaded');
    expect(t.legacyManifestBytes).toHaveLength(2);
    expect(t.legacyManifestBytes[1]).toBeLessThanOrEqual(LEGACY_MANIFEST_BYTES);
    expect(t.refused).toEqual([]);
    expect(t.sent).toEqual(['PUT /v1/analytics/manifest', 'PUT /v1/analytics/manifest']);
    expect(await t.ownerSnapshot()).toEqual({ ...t.snapshot(), pullRequests: [] });
    expect(t.log).toHaveBeenCalledWith('warn', expect.stringContaining('manifest too large (413)'));

    sync.connected();
    sync.stop();
    t.sent.length = 0;
    expect(await sync.sync()).toBe('uploaded');
    expect(t.sent).toEqual(['GET /v1/analytics', 'PUT /v1/analytics/manifest']);
    expect(t.legacyManifestBytes[2]).toBe(t.legacyManifestBytes[1]);
  });

  it('reads the relay manifest after a restart instead of re-uploading', async () => {
    const t = await setup();
    await t.sync().sync();
    t.sent.length = 0;
    expect(await t.sync().sync()).toBe('uploaded');
    expect(t.sent).toEqual(['GET /v1/analytics', 'PUT /v1/analytics/manifest']);
  });

  it('resends everything when the relay lost parts it was thought to hold', async () => {
    const t = await setup();
    const sync = t.sync();
    await sync.sync();
    await clearAnalytics(t.store, 'a', t.host.deviceId);
    t.data.days['2026-11-02'] = day(9);
    t.sent.length = 0;
    expect(await sync.sync()).toBe('uploaded');
    expect(t.sent.filter((s) => s === 'PUT /v1/analytics/part')).toHaveLength(1 + 6);
    expect(await t.ownerSnapshot()).toEqual(t.snapshot());
  });

  it('deletes the relay copy when sharing is turned off, and sends nothing more while off', async () => {
    const t = await setup();
    const sync = t.sync();
    await sync.sync();
    t.setSharing(false);
    expect(await sync.sharingChanged()).toBe('cleared');
    expect((await t.ownerView()).manifest).toBeNull();
    expect(await t.store.list(`analytics:a:${t.host.deviceId}:`)).toEqual([]);
    t.sent.length = 0;
    expect(await sync.sync()).toBe('skipped');
    expect(t.sent).toEqual([]);

    t.setSharing(true);
    expect(await sync.sharingChanged()).toBe('uploaded');
    expect(await t.ownerSnapshot()).toEqual(t.snapshot());
  });

  it('clears a copy an earlier run left when it starts with sharing off', async () => {
    const t = await setup();
    await t.sync().sync();
    t.setSharing(false);
    const restarted = t.sync();
    restarted.start();
    restarted.stop();
    expect(await restarted.sync()).toBe('cleared');
    expect((await t.ownerView()).manifest).toBeNull();
  });

  it('skips quietly while the computer is not connected, and retries a clear once it is', async () => {
    const t = await setup();
    t.setConnected(false);
    expect(await t.sync().sync()).toBe('skipped');
    t.setConnected(true);
    const sync = t.sync();
    await sync.sync();
    t.setSharing(false);
    t.setConnected(false);
    expect(await sync.sharingChanged()).toBe('skipped');
    t.setConnected(true);
    expect(await sync.sync()).toBe('cleared');
    expect((await t.ownerView()).manifest).toBeNull();
  });
});
