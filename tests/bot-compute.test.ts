import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { ComputeHost, confirmPair, identity, pairingFingerprint } from '../src/main/bot-compute';
import { capabilities, parseReply } from '../src/shared/bot-compute';

it('limits capability negotiation to versioned job operations', () => {
  const { scope } = fixture();
  const offer = { version: 1, peer: scope.peer, host: scope.host, features: ['resume', 'events'] };
  expect(capabilities.parse(offer)).toEqual(offer);
  expect(() => capabilities.parse({ ...offer, features: ['shell'] })).toThrow();
});

function fixture() {
  const pc = generateKeyPairSync('ed25519').privateKey;
  const mac = generateKeyPairSync('ed25519').privateKey;
  const peer = identity(pc);
  const host = new ComputeHost(identity(mac));
  const pair = host.begin(peer, randomUUID());
  const fingerprint = pairingFingerprint(pair);
  const proof = confirmPair(pair, pc, fingerprint);
  function link() {
    host.enable();
    host.accept(pair, proof, mac, fingerprint);
    return host.grant(peer, 'project', 'checkout');
  }
  const scope = { version: 1, host: identity(mac), peer, job: randomUUID() } as const;
  const start = { ...scope, kind: 'start', bot: 'bot', project: 'project', commit: 'a'.repeat(40), prompt: 'test', runtime: 'pi', model: 'model' } as const;
  return { host, peer, mac, pair, proof, fingerprint, link, scope, start };
}

it('requires hosting, both consents on the exact pending identities and a local grant', () => {
  const { host, peer, mac, pair, proof, fingerprint, start } = fixture();
  const request = { ...start, grant: randomUUID() };
  expect(() => host.accept(pair, proof, mac, fingerprint)).toThrow();
  host.enable();
  expect(() => host.grant(peer, 'project', 'checkout')).toThrow();
  expect(() => host.accept(pair, proof, mac, 'wrong')).toThrow();
  expect(() => host.accept(pair, fixture().proof, mac, fingerprint)).toThrow();
  host.accept(pair, proof, mac, fingerprint);
  expect(() => host.accept(pair, proof, mac, fingerprint)).toThrow();
  expect(() => host.receive(peer, request)).toThrow();
});

it('binds authenticated sender, project, exact payload and durable receipt', () => {
  const { host, peer, start, link } = fixture();
  const request = { ...start, grant: link() };
  expect(() => host.receive(start.host, request)).toThrow();
  for (const patch of [{ version: 2 }, { project: 'other' }, { commit: 'HEAD' }, { shell: 'x' }, { host: peer }]) {
    expect(() => host.receive(peer, { ...request, ...patch })).toThrow();
  }
  const first = host.receive(peer, request);
  expect(first.effect).toMatchObject({ kind: 'start', checkout: 'checkout' });
  const restarted = new ComputeHost(start.host, JSON.parse(JSON.stringify(host.snapshot())));
  expect(restarted.receive(peer, request)).toEqual({ reply: first.reply });
  expect(() => restarted.receive(peer, { ...request, prompt: 'changed' })).toThrow();
  expect(() => parseReply(peer, request, first.reply)).toThrow();
  expect(parseReply(start.host, request, first.reply)).toEqual(first.reply);
  restarted.revoke(request.grant);
  expect(() => restarted.receive(peer, request)).toThrow();
});

it('consumes only pending decisions once and rejects controls after unpair', () => {
  const { host, peer, start, scope, link, pair, proof, mac, fingerprint } = fixture();
  const grant = link();
  host.receive(peer, { ...start, grant });
  const answer = { ...scope, grant, kind: 'answer', seq: 1, approval: randomUUID(), allow: true };
  expect(() => host.receive(peer, answer)).toThrow();
  host.awaitApproval(scope.job, answer.approval);
  host.receive(peer, answer);
  expect(() => host.receive(peer, answer)).toThrow();
  expect(() => host.receive(peer, { ...answer, seq: 2 })).toThrow();
  host.unpair(peer);
  expect(() => host.accept(pair, proof, mac, fingerprint)).toThrow();
  expect(() => host.receive(peer, { ...scope, grant, kind: 'stop', seq: 2 })).toThrow();
});
