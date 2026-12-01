import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { RemoteMirrorTransport } from '../src/main/remote/mirror-transport';
import type { SealedBlob } from '../src/shared/crypto';

const sessionPath = '/v1/mirror/s1';
const clearPath = '/v1/mirror';
const retryMs = 15;

type Request = { method: 'PUT' | 'DELETE'; path: string; blob?: SealedBlob; reply: (response: Response) => void };

it('keeps the final transcript when two uploads are ready before the relay answers', async () => {
  const relay = new Map<string, SealedBlob>();
  const pending: Array<() => void> = [];
  const transport = new RemoteMirrorTransport({
    enrolled: () => true,
    isOff: () => false,
    log: () => undefined,
    relayFetch: (path, init) => new Promise((reply) => {
      const blob = JSON.parse(String(init?.body)) as SealedBlob;
      pending.push(() => {
        relay.set(path, blob);
        reply(new Response(null, { status: 204 }));
      });
    })
  });

  const first = transport.put('session', 's1', { iv: 'iv', ct: 'draft' });
  const final = transport.put('session', 's1', { iv: 'iv', ct: 'final transcript' });
  // Complete the newest dispatched request first, then drain the remaining request.
  pending.pop()?.();
  await Promise.race([first, final]);
  pending.shift()?.();
  await Promise.all([first, final]);
  expect(relay.get(sessionPath)?.ct).toBe('final transcript');
});

it('L3: an offline mirror retains the newest publication and honors clear barriers', async () => {
  const command = fc.oneof(
    { weight: 4, arbitrary: fc.constant('publish') },
    { weight: 2, arbitrary: fc.constant('complete newest') },
    fc.constantFrom('clear', 'complete oldest', 'fail clear', 'tick')
  );
  await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 24 }), async (steps) => {
    vi.useFakeTimers();
    const relay = new Map<string, SealedBlob>();
    const pending: Request[] = [];
    const dispatched: Request[] = [];
    const transport = new RemoteMirrorTransport({
      enrolled: () => true,
      isOff: () => false,
      log: () => undefined,
      retryMs,
      relayFetch: (path, init) => new Promise((reply) => {
        if (init?.method !== 'PUT' && init?.method !== 'DELETE') throw new Error(`Unexpected mirror method: ${init?.method}`);
        const blob = typeof init.body === 'string' ? JSON.parse(init.body) as SealedBlob : undefined;
        const request: Request = { method: init.method, path, blob, reply };
        pending.push(request);
        dispatched.push(request);
      })
    });

    // The oracle orders revisions by the desktop's publication commands, not by the relay's
    // arrival order. Each successful DELETE acknowledges the clear requests preceding its send.
    const publications = new Map<string, { revision: number; afterClear: number }>();
    const clearsOwed = new Set<number>();
    const covers = new Map<Request, number[]>();
    let lastClear = -1;
    let newestStored: number | undefined;
    let latestIntent: { revision: number; failures: number } | undefined;
    let failures = 0;
    let unsettled = 0;
    const errors: unknown[] = [];
    const track = (operation: Promise<boolean>) => {
      unsettled++;
      void operation.then(() => { unsettled--; }, (error: unknown) => {
        errors.push(error);
        unsettled--;
      });
    };

    const complete = (request: Request | undefined, ok = true) => {
      if (!request) return;
      pending.splice(pending.indexOf(request), 1);
      if (!ok) failures++;
      if (ok && request.method === 'DELETE') {
        relay.clear();
        newestStored = undefined;
        for (const clear of covers.get(request) ?? []) clearsOwed.delete(clear);
      } else if (ok && request.blob) {
        // routes.ts's mirrorPutSession passes the opaque blob to putMirrorSession. That
        // transaction unconditionally replaces the session entry; updatedAt is relay time,
        // not a client version fence. A completion here models application AND HTTP answer.
        relay.set(request.path, request.blob);
        const publication = publications.get(request.blob.ct);
        if (!publication) throw new Error(`Unknown publication: ${request.blob.ct}`);
        newestStored = Math.max(newestStored ?? -1, publication.revision);
      }
      request.reply(new Response(null, { status: ok ? 204 : 503 }));
    };

    const check = (where: string) => {
      expect(errors, where).toEqual([]);
      for (const request of dispatched.splice(0)) {
        if (request.method === 'PUT') {
          expect(request.path, where).toBe(sessionPath);
          expect([...clearsOwed], `${where}: new PUT sent before a requested clear was confirmed`).toEqual([]);
          expect(request.blob && publications.get(request.blob.ct)?.afterClear, `${where}: superseded PUT sent`).toBe(lastClear);
        } else {
          expect(request.path, where).toBe(clearPath);
          // An already dispatched PUT may finish while the clear is draining, but the
          // DELETE must not race it, and new PUTs must wait for the DELETE's confirmation.
          expect(pending.filter((r) => r !== request), `${where}: DELETE raced another request`).toEqual([]);
          covers.set(request, [...clearsOwed]);
        }
      }
      expect(relay.get(sessionPath)?.ct, `${where}: relay must retain the newest applied desktop publication`)
        .toBe(newestStored === undefined ? undefined : `snapshot-${newestStored}`);
    };

    try {
      for (const [revision, action] of steps.entries()) {
        switch (action) {
          case 'publish': {
            const afterClear = lastClear;
            const ct = `snapshot-${revision}`;
            publications.set(ct, { revision, afterClear });
            latestIntent = { revision, failures };
            // Same contract as RemoteMirror.publish's current callback: an upload waiting
            // to leave can be invalidated by a clear (e.g. a key rotation).
            track(transport.put('session', 's1', { iv: 'iv', ct }, () => afterClear === lastClear));
            break;
          }
          case 'clear':
            lastClear = revision;
            latestIntent = undefined;
            clearsOwed.add(revision);
            track(transport.clear());
            break;
          case 'complete oldest': complete(pending[0]); break;
          case 'complete newest': complete(pending.at(-1)); break;
          case 'fail clear': complete(pending.find((r) => r.method === 'DELETE'), false); break;
          case 'tick': await vi.advanceTimersToNextTimerAsync(); break;
        }
        await vi.advanceTimersByTimeAsync(0);
        check(`step ${revision}: ${action}`);
      }

      // Fair suffix: no more failures; let pending requests and timer-driven retries settle.
      // A bound makes a missing or looping retry an assertion failure, not a hung test.
      for (let i = 0; i < steps.length + 2 && (pending.length || vi.getTimerCount()); i++) {
        if (pending.length) complete(pending[0]);
        else await vi.advanceTimersToNextTimerAsync();
        await vi.advanceTimersByTimeAsync(0);
        check(`drain ${i}`);
      }
      expect(pending).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(unsettled).toBe(0);
      expect([...clearsOwed], 'every requested clear must be confirmed after the relay recovers').toEqual([]);
      check('settled');
      // A PUT waiting on a failed DELETE may return false; that is not a publication.
      // Without such a failure, also check that the latest intended upload wasn't dropped.
      if (latestIntent && latestIntent.failures === failures) {
        expect(relay.get(sessionPath)?.ct, 'latest publication after settling').toBe(`snapshot-${latestIntent.revision}`);
      }
    } finally {
      transport.cancelRetry();
      vi.useRealTimers();
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[['publish', 'clear', 'complete oldest', 'fail clear', 'tick', 'publish', 'complete oldest', 'complete oldest']]]
  });
});
