/**
 * L3 formal checks for AnalyticsSync: bounded fast-check models, not exhaustive proof.
 * Clear before upload: a later sync sends no upload until the relay confirms an owed clear. This is
 * about subsequent syncs, not retries inside an active upload: a manifest 409 can still cause a
 * resend before the queued DELETE. Not covered: process restarts, real relay storage.
 * Coalescing: syncs run one at a time and every request made during an active sync folds into one
 * follow-up. Not covered: clear ordering, relay failures, process restarts.
 */
import { setImmediate } from 'node:timers/promises';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { ANALYTICS_FIRST_SYNC_MS, AnalyticsSync } from '../src/main/remote/analytics-sync';
import { buildAnalyticsSnapshot } from '../src/shared/analytics/snapshot';

const snapshot = buildAnalyticsSnapshot({
  days: {}, sessions: [], tools: {}, modelTools: {}, harnessTools: {}, harnessModelTools: {}, reports: {},
}, { generatedAt: 1_700_000_000_000, appVersion: '0.10.1', platform: 'win32' });
const bounds = { numRuns: 64, seed: process.env.CI ? 20261201 : undefined };
const ok = () => new Response(null, { status: 204 });

describe('L3: analytics-sync clear-before-upload', () => {
  it('waits for a refused clear before uploading when sharing is re-enabled', async () => {
    let sharing = true;
    let clearStatus = 503;
    const requests: string[] = [];
    const sync = new AnalyticsSync({
      sharing: () => sharing,
      snapshot: () => snapshot,
      request: async (path, init) => {
        const method = init?.method ?? 'GET';
        requests.push(`${method} ${path}`);
        if (method === 'DELETE') return new Response(null, { status: clearStatus });
        return method === 'PUT' ? ok() : Response.json({ manifest: null });
      },
      log: () => undefined,
    });

    sharing = false;
    expect(await sync.sharingChanged()).toBe('failed');
    sharing = true;
    await sync.sharingChanged();
    expect(requests.filter((request) => request.startsWith('PUT ')), 'upload before clear confirmation').toEqual([]);
    expect(requests).toEqual(['DELETE /v1/analytics', 'DELETE /v1/analytics']);

    clearStatus = 204;
    requests.length = 0;
    expect(await sync.sync()).toBe('uploaded');
    expect(requests.slice(0, 2)).toEqual(['DELETE /v1/analytics', 'PUT /v1/analytics/part?id=tools']);
    expect(requests.at(-1)).toBe('PUT /v1/analytics/manifest');
  });

  it('attempts the owed clear in the follow-up after sharing is disabled mid-upload', async () => {
    let sharing = true;
    const requests: string[] = [];
    const manifest = Promise.withResolvers<Response>();
    const sync = new AnalyticsSync({
      sharing: () => sharing,
      snapshot: () => snapshot,
      request: async (path, init) => {
        const method = init?.method ?? 'GET';
        requests.push(`${method} ${path}`);
        if (method === 'DELETE') return new Response(null, { status: 503 });
        if (method === 'PUT' && path === '/v1/analytics/manifest') return manifest.promise;
        return method === 'PUT' ? ok() : Response.json({ manifest: null });
      },
      log: () => undefined,
    });

    const uploading = sync.sync();
    try {
      await vi.waitFor(() => expect(requests.at(-1)).toBe('PUT /v1/analytics/manifest'));
      const beforeDisable = requests.length;
      sharing = false;
      const disabling = sync.sharingChanged();
      manifest.resolve(ok());
      await disabling;
      await vi.waitFor(() => expect(requests.slice(beforeDisable)).toContain('DELETE /v1/analytics'));
      expect(requests.slice(beforeDisable), 'upload sent after sharing was disabled').toEqual(['DELETE /v1/analytics']);
    } finally {
      manifest.resolve(ok());
      await uploading;
    }
  });

  it('sends no upload in a later sync until the relay confirms an owed clear', async () => {
    const step = fc.constantFrom('relay offline', 'relay refuses clear', 'relay misses DELETE', 'relay healthy', 'disable sharing', 'enable sharing', 'sync');
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
      let sharing = true;
      let relay: 'relay offline' | 'relay refuses clear' | 'relay misses DELETE' | 'relay healthy' = 'relay healthy';
      const events: string[] = [];
      const sync = new AnalyticsSync({
        sharing: () => sharing,
        snapshot: () => snapshot,
        request: async (path, init) => {
          if (relay === 'relay offline') return null;
          if (init?.method === 'PUT') events.push(`PUT ${path}`);
          if (init?.method === 'DELETE') {
            // Only the DELETE misses the connection; a later request in the same run could succeed.
            if (relay === 'relay misses DELETE') return null;
            if (relay === 'relay refuses clear') return new Response(null, { status: 503 });
            events.push('clear confirmed');
            return ok();
          }
          return init?.method === 'PUT' ? ok() : Response.json({ manifest: null });
        },
        log: () => undefined,
      });

      // Only an acknowledged deletion discharges a sharing-off request. A failed or absent reply
      // does not, and turning sharing back on does not erase the obligation either.
      let needsConfirmation = false;
      for (const [index, action] of steps.entries()) {
        if (action === 'disable sharing' || action === 'enable sharing') {
          sharing = action === 'enable sharing';
          if (!sharing) needsConfirmation = true;
          await sync.sharingChanged();
        } else if (action === 'sync') {
          await sync.sync();
        } else {
          relay = action;
        }
        for (const event of events.splice(0)) {
          if (event === 'clear confirmed') needsConfirmation = false;
          else expect(needsConfirmation, `after step ${index}: ${action} sent ${event} before a clear was confirmed`).toBe(false);
        }
      }
    }), {
      ...bounds,
      examples: [
        [['relay refuses clear', 'disable sharing', 'relay healthy', 'sync', 'enable sharing']],
        [['relay misses DELETE', 'disable sharing', 'enable sharing', 'relay healthy', 'sync']],
      ],
    });
  });
});

describe('L3: analytics-sync-coalescing', () => {
  it('serializes uploads and gives each overlapping burst exactly one follow-up', async () => {
    const step = fc.constantFrom('sync', 'reconnect timer fires', 'confirm manifest');
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
      const readSnapshot = vi.fn(() => snapshot);
      const manifests: ((response: Response) => void)[] = [];
      let draining = false;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const sync = new AnalyticsSync({
        sharing: () => true,
        snapshot: readSnapshot,
        request: async (path, init) => {
          if (init?.method === 'PUT' && path === '/v1/analytics/manifest' && !draining) {
            return new Promise<Response>((resolve) => { manifests.push(resolve); });
          }
          return init?.method === 'PUT' ? ok() : Response.json({ manifest: null });
        },
        log: () => undefined,
      });

      // Requests in the same busy window buy one new upload, not one per caller.
      // Count starts at the snapshot boundary, rather than comparing sync() promise identities.
      let expectedStarts = 0;
      let confirmed = 0;
      let waitingCallers = 0;
      const apply = async (action: typeof steps[number], index: number) => {
        if (action === 'confirm manifest') {
          if (confirmed < expectedStarts) {
            const respond = manifests.shift();
            if (!respond) throw new Error('no in-flight manifest to confirm');
            confirmed++;
            if (waitingCallers > 0) expectedStarts++;
            waitingCallers = 0;
            respond(ok());
          }
        } else {
          if (confirmed === expectedStarts) expectedStarts++;
          else waitingCallers++;
          if (action === 'sync') void sync.sync();
          else {
            sync.connected();
            await vi.advanceTimersByTimeAsync(ANALYTICS_FIRST_SYNC_MS);
          }
        }
        // GET/response continuations start the snapshot read before the next event-loop turn.
        // Wait separately for encoding (real crypto/gzip) when expecting a new manifest.
        await setImmediate();
        const context = `after step ${index}: ${action}`;
        expect(readSnapshot, context).toHaveBeenCalledTimes(expectedStarts);
        const inFlight = expectedStarts - confirmed;
        await vi.waitFor(() => expect(manifests, context).toHaveLength(inFlight), { interval: 2 });
        expect(readSnapshot, context).toHaveBeenCalledTimes(expectedStarts);
      };

      try {
        for (const [index, action] of steps.entries()) await apply(action, index);
        // Finish both the active upload and any owed follow-up, even if generation stops mid-burst.
        await apply('confirm manifest', steps.length);
        await apply('confirm manifest', steps.length + 1);
      } finally {
        draining = true;
        for (const respond of manifests) respond(ok());
        sync.stop();
        vi.useRealTimers();
      }
    }), {
      ...bounds,
      examples: [[['sync', 'sync', 'reconnect timer fires', 'confirm manifest', 'sync', 'confirm manifest', 'confirm manifest']]],
    });
  }, 30_000);
});
