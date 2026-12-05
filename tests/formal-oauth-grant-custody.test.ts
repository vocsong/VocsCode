/**
 * L3 formal check (bounded fast-check model): every issued grant in the modeled sign-in is
 * handed off or sent for revocation exactly once, never both. Exchange the code at most once.
 * Uses the real OAuth flow and loopback with a fake issuer. Not covered: issuer-side revocation,
 * renewal, overlapping sign-ins, or token replies lost or received after the detached deadline.
 */
import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { createNativeMcpOAuth } from '../src/main/mcp/oauth';

const issuer = 'https://custody.example/';
const resource = `${issuer}mcp`;
const code = 'fixture-code';
const grantId = 'fixture_grant_00000000000000000001';
const timeoutMs = 10_000;
const actions = fc.constantFrom('headers', 'body', 'abort', 'clear', 'timeout', 'take', 'refuse');
const checkpoint = () => new Promise<void>(resolve => setImmediate(resolve));

// Like fetch, stop waiting for headers on abort without cancelling the issuer's work.
async function receiveHeaders(reply: Promise<Response>, signal?: AbortSignal | null): Promise<Response> {
  if (!signal) return reply;
  const abortError = () => new DOMException('The request was aborted', 'AbortError');
  if (signal.aborted) throw abortError();
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(abortError());
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([reply, interrupted.promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

it.each(['device', 'refresh'] as const)('L3: preserves %s grant custody and exchanges the code at most once', async kind => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await fc.assert(fc.asyncProperty(fc.array(actions, { maxLength: 16 }), async steps => {
      // The model records issuer commitments and caller observations, not OAuth's grant slots.
      const model = { issued: false, bodyDelivered: false, cancelled: false, refused: false };
      const exchanges: (string | null)[] = [];
      const revoked: string[] = [];
      const handedOff: string[] = [];
      const controller = new AbortController();
      const browser = Promise.withResolvers<URL>();
      const headers = Promise.withResolvers<Response>();
      const body = Promise.withResolvers<void>();
      const refusal = () => Response.json({ error: 'invalid_grant' }, { status: 400 });
      const recordRevocation = ({ refreshToken }: { refreshToken: string }) => { revoked.push(refreshToken); };
      const oauth = createNativeMcpOAuth({
        issuer, resource, scopes: ['fixture:read'], clientId: 'fixture-client', timeoutMs,
        ...(kind === 'device'
          ? { deviceName: 'Fixture device', onAbandonedDeviceGrant: recordRevocation }
          : { keepRefreshToken: true, onAbandonedRefreshGrant: recordRevocation }),
        openExternal: async url => { browser.resolve(new URL(url)); },
        fetch: async (input, init) => {
          const url = new URL(input);
          if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
            return Response.json({ resource, authorization_servers: [issuer] });
          }
          if (url.pathname === '/.well-known/oauth-authorization-server') {
            return Response.json({
              issuer, authorization_endpoint: `${issuer}authorize`, token_endpoint: `${issuer}token`,
              response_types_supported: ['code'], code_challenge_methods_supported: ['S256'],
              token_endpoint_auth_methods_supported: ['none']
            });
          }
          if (url.href === `${issuer}token` && init?.method === 'POST') {
            exchanges.push(new URLSearchParams(String(init.body)).get('code'));
            // Any SDK retry is observable without blocking the schedule on a second gate.
            return receiveHeaders(exchanges.length === 1 ? headers.promise : Promise.resolve(refusal()), init.signal);
          }
          throw new Error(`Unexpected fixture request: ${url.pathname}`);
        }
      });

      function issue() {
        model.issued = true;
        const payload = new TextEncoder().encode(JSON.stringify({
          access_token: 'fixture-access', refresh_token: grantId, token_type: 'Bearer', expires_in: 300,
          ...(kind === 'device' ? { device_id: 'fixture-device', device_expires_at: Date.now() + 600_000 } : {})
        }));
        headers.resolve(new Response(new ReadableStream({
          async pull(stream) {
            await body.promise;
            stream.enqueue(payload);
            stream.close();
          }
        }, { highWaterMark: 0 })));
      }

      function check(where: string, terminal = false) {
        expect(exchanges, `code exchanges ${where}`).toEqual([code]);
        const disposed = [...handedOff, ...revoked];
        expect(disposed.length, `grant disposition count ${where}`).toBeLessThanOrEqual(model.issued ? 1 : 0);
        expect(disposed.every(id => id === grantId), `grant identity ${where}`).toBe(true);
        if (model.issued && (terminal || (model.cancelled && model.bodyDelivered))) {
          expect(disposed.length, `issued grant was neither handed off nor revoked ${where}`).toBe(1);
        }
      }

      const login = oauth.authorize(controller.signal);
      // Observe rejection immediately, including before the browser opens.
      const settled = login.then(() => 'authorized' as const, () => 'rejected' as const);
      try {
        const authorization = await Promise.race([browser.promise, settled]);
        if (!(authorization instanceof URL)) throw new Error(`Sign-in ${authorization} before opening the browser`);
        const callback = new URL(authorization.searchParams.get('redirect_uri')!);
        callback.searchParams.set('state', authorization.searchParams.get('state')!);
        callback.searchParams.set('code', code);
        const response = await fetch(callback);
        expect(response.status).toBe(200);
        await response.text();
        await checkpoint();
        check('after loopback callback');

        for (const [i, action] of steps.entries()) {
          if (action === 'headers' && !model.issued && !model.refused) issue();
          if (action === 'body' && model.issued) { model.bodyDelivered = true; body.resolve(); }
          if (action === 'refuse' && !model.issued && !model.refused) {
            model.refused = true;
            headers.resolve(refusal());
          }
          if (action === 'clear') { model.cancelled = true; oauth.clear(); }
          if (action === 'abort' || action === 'timeout') {
            if (!model.bodyDelivered) model.cancelled = true;
            if (action === 'abort') controller.abort();
            else await vi.advanceTimersByTimeAsync(timeoutMs);
          }
          if (action === 'take' && model.bodyDelivered) {
            const grant = kind === 'device' ? oauth.takeDeviceGrant() : oauth.takeRefreshGrant();
            if (grant) handedOff.push(grant.refreshToken);
          }
          await checkpoint();
          check(`after step ${i + 1} (${action})`);
        }
      } finally {
        // End the case with no grant still eligible to be taken. Drain any pending issuer reply.
        oauth.clear();
        if (!model.issued && !model.refused) headers.resolve(refusal());
        body.resolve();
        await settled;
        await checkpoint();
      }
      check('after final clear and drain', true);
    }), {
      numRuns: 64,
      seed: process.env.CI ? 20261201 : undefined,
      examples: [[['headers', 'clear', 'body', 'take']]],
    });
  } finally {
    vi.useRealTimers();
  }
}, 15_000);

it('revokes a late refresh grant after sign-in is cancelled', async () => {
  const clientId = 'fixture-registered-client';
  const browser = Promise.withResolvers<URL>();
  const exchangeSent = Promise.withResolvers<void>();
  const headers = Promise.withResolvers<Response>();
  const controller = new AbortController();
  const revoke = vi.fn<(grant: { clientId: string; refreshToken: string }) => void>();
  const oauth = createNativeMcpOAuth({
    issuer, resource, scopes: ['fixture:read'], timeoutMs,
    keepRefreshToken: true, onAbandonedRefreshGrant: revoke,
    openExternal: async url => { browser.resolve(new URL(url)); },
    fetch: async (input, init) => {
      switch (new URL(input).pathname) {
        case '/.well-known/oauth-protected-resource/mcp':
          return Response.json({ resource, authorization_servers: [issuer] });
        case '/.well-known/oauth-authorization-server':
          return Response.json({
            issuer, authorization_endpoint: `${issuer}authorize`, token_endpoint: `${issuer}token`,
            registration_endpoint: `${issuer}register`, response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none']
          });
        case '/register': return Response.json({ ...JSON.parse(String(init?.body)), client_id: clientId }, { status: 201 });
        case '/token':
          expect(init?.method).toBe('POST');
          exchangeSent.resolve();
          return receiveHeaders(headers.promise, init?.signal);
        default: throw new Error('Unexpected fixture request');
      }
    }
  });
  const signIn = oauth.authorize(controller.signal).then(() => 'authorized', () => 'cancelled');
  try {
    const authorization = await Promise.race([browser.promise, signIn]);
    if (!(authorization instanceof URL)) throw new Error('Sign-in ended before opening the browser');
    const callback = new URL(authorization.searchParams.get('redirect_uri')!);
    callback.searchParams.set('state', authorization.searchParams.get('state')!);
    callback.searchParams.set('code', code);
    const response = await fetch(callback);
    expect(response.status).toBe(200);
    await response.text();
    expect(await Promise.race([exchangeSent.promise, signIn])).toBeUndefined();

    controller.abort();
    expect(await signIn).toBe('cancelled');
    oauth.clear(); // The Hub clears its dynamic registration when a connection is cancelled.
    headers.resolve(Response.json({
      access_token: 'fixture-access', refresh_token: grantId, token_type: 'Bearer', expires_in: 300
    }));
    await checkpoint();

    expect(oauth.takeRefreshGrant() === undefined, 'late grant was still available for handoff').toBe(true);
    expect(revoke.mock.calls.length, 'late refresh grant revocation count').toBe(1);
    const [args] = revoke.mock.calls;
    expect(args.length).toBe(1);
    const [grant] = args;
    expect(Object.keys(grant).sort()).toEqual(['clientId', 'refreshToken']);
    expect(grant.clientId === clientId, 'revocation client identity').toBe(true);
    expect(grant.refreshToken === grantId, 'revocation grant identity').toBe(true);
  } finally {
    oauth.clear();
    headers.resolve(Response.json({ error: 'invalid_grant' }, { status: 400 }));
    await signIn;
    await checkpoint();
  }
});
