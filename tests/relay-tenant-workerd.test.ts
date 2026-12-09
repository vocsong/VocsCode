/** Account isolation against the REAL relay Worker running locally in workerd (Worker entry, edge
 *  limits, per-account Hub Durable Objects, real TCP WebSockets), driven by the real RemoteHost and
 *  RelayClient. Runs on every `npm test` and in the relay deploy gate; no account or network.
 *
 *  Desktops no longer pair browsers, but the relay keeps serving its pairing and owner routes to
 *  released desktops (v0.14.0 and older; docs/RELAY.md, "Retired: paired-browser access"). This
 *  suite keeps the tenant boundary of those routes covered on the real runtime until they are
 *  removed: Connect with Vocs enrollment, owner computer lists, analytics reads, device-token
 *  access across accounts, caller-supplied internal routing headers, and cross-account pair
 *  requests. It replaces the account half of the retired paired-browser workerd suite. */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { memoryVault, RelayClient } from '../relay/src/web-client';
import { ACCOUNT_ASSERTION_HEADER, createAccountAssertion, INTERNAL_ACCOUNT_AUTH_HEADER, INTERNAL_ACCOUNT_ID_HEADER } from '../relay/src/account';
import { RemoteHost } from '../src/main/remote/host';
import type { HostCredentials } from '../src/main/remote/relay-client';
import { generateKeyIdentity, publicOf, sign, tokenProofPayload } from '../src/shared/crypto';
import { startLocalRelay, type LocalRelay } from './support/local-relay';

let relay: LocalRelay;

beforeAll(async () => {
  relay = await startLocalRelay();
}, 60_000);

afterAll(async () => {
  await relay?.stop();
});

it('keeps the owner routes shut without the landing credential', async () => {
  expect((await fetch(`${relay.origin}/v1/owner/hosts`)).status).toBe(401);
});

it.each([
  ['existing GitHub-era accounts', 'github:710001', 'github:710002'],
  ['self-service Vocs accounts', `vocs:${'a'.repeat(42)}A`, `vocs:${'b'.repeat(42)}A`],
])('isolates %s across enrollment, analytics, device registries and pair requests', async (_kind, accountA, accountB) => {
  const origin = relay.origin;
  const makeOwnerFetch = (accountId: string): typeof fetch => async (input, init = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    if (url.pathname.startsWith('/v1/')) {
      headers.set(ACCOUNT_ASSERTION_HEADER, await createAccountAssertion(accountId, init.method ?? 'GET', url.pathname, relay.accountAssertionSecret));
    }
    if (url.pathname.startsWith('/v1/owner/')) headers.set('authorization', `Bearer ${relay.enrollToken}`);
    return fetch(input, { ...init, headers });
  };
  const wsFactory = (url: string, onMessage: (raw: string) => void, onClose: () => void) => {
    const ws = new WebSocket(url);
    const queue: string[] = [];
    ws.on('open', () => { for (const raw of queue.splice(0)) ws.send(raw); });
    ws.on('message', (data) => onMessage(String(data)));
    ws.on('close', () => onClose());
    ws.on('error', () => undefined);
    return { send: (raw: string) => (ws.readyState === WebSocket.OPEN ? ws.send(raw) : void queue.push(raw)), close: () => ws.close() };
  };
  const until = async (check: () => boolean, what: string) => {
    const deadline = Date.now() + 20_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  const createAccount = async (accountId: string, name: string) => {
    const secrets = new Map<string, string>();
    const host = new RemoteHost({
      secrets: { get: async (key) => secrets.get(key), set: async (key, value) => void secrets.set(key, value) },
      pushState: () => undefined,
      log: () => undefined
    });
    const owner = new RelayClient({ vault: memoryVault(), wsFactory, fetchImpl: makeOwnerFetch(accountId) });
    let link = '';
    await host.signIn(origin, async (url) => void (link = url), `${name} PC`);
    const nonceHash = new URL(link).searchParams.get('connect');
    expect(nonceHash).toMatch(/^[0-9a-f]{64}$/);
    await owner.addComputer(origin, nonceHash!);
    await until(() => host.state().status === 'online', `${name} to enroll and connect`);
    const added = await owner.addedComputer(origin, nonceHash!);
    expect(added.status).toBe('redeemed');
    const credential = JSON.parse(secrets.get('remote-host')!) as HostCredentials;
    return { host, owner, hostId: added.hostDeviceId!, credential };
  };
  const a = await createAccount(accountA, 'Account A');
  const b = await createAccount(accountB, 'Account B');
  try {
    // Each account lists only its own computer.
    expect((await a.owner.ownerHosts(origin)).map((entry) => entry.deviceId)).toEqual([a.hostId]);
    expect((await b.owner.ownerHosts(origin)).map((entry) => entry.deviceId)).toEqual([b.hostId]);

    // Analytics a computer uploads are readable by its own account only.
    const part = { hash: 'a'.repeat(64), data: 'dGVzdA==' };
    const write = (body: unknown) => ({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await a.host.analyticsRequest('/v1/analytics/part?id=tools', write(part)))?.status).toBe(200);
    expect((await a.host.analyticsRequest('/v1/analytics/manifest', write({
      schemaVersion: 1, generatedAt: Date.now(), appVersion: '0.15.0', platform: 'test',
      parts: [{ id: 'tools', hash: part.hash, bytes: 4 }],
    })))?.status).toBe(200);
    const partUrl = `${origin}/v1/owner/analytics/part?host=${encodeURIComponent(a.hostId)}&id=tools`;
    const same = await makeOwnerFetch(accountA)(partUrl);
    expect(same.status).toBe(200);
    expect(await same.json()).toEqual(part);
    for (const other of [accountB, 'vocs-v1']) {
      const owner = makeOwnerFetch(other);
      const list = await owner(`${origin}/v1/owner/analytics`);
      expect(list.status).toBe(200);
      expect((await list.json() as { hosts: { hostId: string }[] }).hosts.map((h) => h.hostId)).not.toContain(a.hostId);
      expect((await owner(partUrl)).status).toBe(404);
    }

    // A device token works only under its own account, and caller-supplied internal routing
    // headers are stripped rather than trusted.
    const accessFor = async (credential: HostCredentials) => {
      const query = `?device=${encodeURIComponent(credential.deviceId!)}`;
      const challengeResponse = await fetch(`${origin}/v1/token/challenge${query}`, { method: 'POST', headers: { authorization: `Bearer ${credential.deviceToken}` } });
      expect(challengeResponse.status).toBe(200);
      const { challenge } = await challengeResponse.json() as { challenge: string };
      const tokenResponse = await fetch(`${origin}/v1/token${query}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credential.deviceToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ challenge, signature: await sign(credential.identity, tokenProofPayload(credential.deviceId!, challenge)) })
      });
      expect(tokenResponse.status).toBe(200);
      return (await tokenResponse.json() as { accessToken: string }).accessToken;
    };
    const aAccess = await accessFor(a.credential);
    const bAccess = await accessFor(b.credential);
    const matchingAccount = await fetch(`${origin}/v1/devices?device=${encodeURIComponent(a.hostId)}`, {
      headers: {
        authorization: `Bearer ${aAccess}`,
        [ACCOUNT_ASSERTION_HEADER]: await createAccountAssertion(accountA, 'GET', '/v1/devices', relay.accountAssertionSecret),
        [INTERNAL_ACCOUNT_ID_HEADER]: accountB,
        [INTERNAL_ACCOUNT_AUTH_HEADER]: '1'
      }
    });
    expect(matchingAccount.status).toBe(200);
    // Account A's registry, not account B's, despite the forged routing headers.
    expect((await matchingAccount.json() as { deviceId: string }[]).map((d) => d.deviceId)).toEqual([a.hostId]);
    const mismatchedAccount = await fetch(`${origin}/v1/devices?device=${encodeURIComponent(b.hostId)}`, {
      headers: {
        authorization: `Bearer ${bAccess}`,
        [ACCOUNT_ASSERTION_HEADER]: await createAccountAssertion(accountA, 'GET', '/v1/devices', relay.accountAssertionSecret)
      }
    });
    expect(mismatchedAccount.status).toBe(403);

    // The legacy owner pair request, which released desktops answer, still works for the owner's own
    // online computer: it mints a code and a poll capability. (This desktop ignores the request.)
    const pairRequest = async (accountId: string, hostDeviceId: string) => makeOwnerFetch(accountId)(`${origin}/v1/owner/pair-request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hostDeviceId, webPub: publicOf(await generateKeyIdentity()), name: 'Legacy browser' })
    });
    const own = await pairRequest(accountA, a.hostId);
    expect(own.status).toBe(200);
    const minted = await own.json() as { code?: unknown; pollToken?: unknown };
    expect(typeof minted.code).toBe('string');
    expect(typeof minted.pollToken).toBe('string');
    // Another account cannot reach that computer: its Hub has no socket for it.
    const cross = await pairRequest(accountB, a.hostId);
    expect(cross.status).toBe(409);
    expect(await cross.json()).toMatchObject({ error: 'host-offline' });
    // A pending code A's computer mints (as released desktops do) lives only in A's Hub. Routed to
    // A's Hub, B's claim of a pending code would succeed; isolated, it finds nothing.
    const started = await fetch(`${origin}/v1/pair/start?device=${encodeURIComponent(a.hostId)}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${aAccess}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Account A PC', platform: 'test' })
    });
    expect(started.status).toBe(200);
    const pending = await started.json() as { code?: unknown };
    expect(typeof pending.code).toBe('string');
    const claim = async (accountId: string) => makeOwnerFetch(accountId)(`${origin}/v1/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: pending.code, webPub: publicOf(await generateKeyIdentity()), name: 'Legacy browser' })
    });
    expect((await claim(accountB)).status).toBe(401);
    // Control: the same code was claimable all along, in its own account.
    const ownClaim = await claim(accountA);
    expect(ownClaim.status).toBe(200);
    expect(typeof (await ownClaim.json() as { pollToken?: unknown }).pollToken).toBe('string');
  } finally {
    await a.owner.revokeDevice(a.hostId).catch(() => undefined);
    await b.owner.revokeDevice(b.hostId).catch(() => undefined);
    await a.host.disable();
    await b.host.disable();
  }
}, 120_000);
