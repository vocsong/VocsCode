import fc from 'fast-check';
import { afterEach, expect, it, vi } from 'vitest';
import { RelayClient } from '../src/main/remote/relay-client';
import { generateIdentity } from '../src/shared/crypto';

const relayUrl = 'https://relay.example.test';
const seed = process.env.CI ? 20261201 : undefined;
const numRuns = 64;

afterEach(() => vi.unstubAllGlobals());

it('L3: shares the initial token refresh and retries a 401 exactly once with a fresh token', async () => {
  const creds = { identity: await generateIdentity(), relayUrl, deviceId: 'fixture-host', deviceToken: 'fixture-refresh', clients: {} };
  const status = fc.constantFrom(200, 401, 503);
  const step = fc.tuple(status, status);
  const token = (generation: number) => `fixture-access-${generation}`;

  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), fc.integer({ min: 2, max: 5 }), async (steps, callers) => {
    let issued = 0;
    let replies: number[] = [];
    const observed: string[] = [];
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      switch (new URL(input).pathname) {
        case '/v1/token/challenge':
          observed.push('challenge');
          return Response.json({ challenge: 'fixture-challenge' });
        case '/v1/token':
          observed.push('issue');
          return Response.json({ accessToken: token(++issued), expiresAt: Date.now() + 3_600_000 });
        case '/v1/formal-check': {
          observed.push(new Headers(init.headers).get('authorization') ?? '(no authorization)');
          const next = replies.shift();
          if (next === undefined) throw new Error('more than two attempts');
          return new Response(null, { status: next });
        }
        default:
          throw new Error('unexpected relay route');
      }
    });
    const client = new RelayClient({ getCreds: () => creds, onCredentialRejected: async () => { throw new Error('refresh credential was not rejected'); } });
    const tokens = await Promise.all(Array.from({ length: callers }, () => client.accessToken()));
    expect(tokens).toEqual(Array.from({ length: callers }, () => token(1)));
    expect(observed).toEqual(['challenge', 'issue']);

    // Model token generations by REST outcomes, never by reading the client's token cache.
    let generation = 1;
    for (const [i, [first, second]] of steps.entries()) {
      replies = [first, second];
      observed.length = 0;
      const expected = [`Bearer ${token(generation)}`];
      if (first === 401) expected.push('challenge', 'issue', `Bearer ${token(++generation)}`);
      const response = await client.fetch('/v1/formal-check');
      expect(observed, `HTTP exchanges after step ${i + 1}`).toEqual(expected);
      expect(response.status, `response after step ${i + 1}`).toBe(first === 401 ? second : first);
    }
  }), {
    numRuns,
    seed,
    examples: [[[[200, 503], [401, 401], [401, 200]], 3]],
  });
}, 15_000);
