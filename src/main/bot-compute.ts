import { createHash, createPublicKey, randomUUID, sign, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import { computeRequest, machineKey, pairing, startJob, type ComputeReply, type ComputeRequest, type Pairing } from '../shared/bot-compute';

function requireTrust(condition: unknown): asserts condition {
  if (!condition) throw new Error('Compute consent or request binding invalid');
}

export function identity(privateKey: KeyObject): string {
  requireTrust(privateKey.type === 'private' && privateKey.asymmetricKeyType === 'ed25519');
  return machineKey.parse(createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64'));
}

function transcript(input: Pairing) {
  const p = pairing.parse(input);
  return Buffer.from(JSON.stringify(['vocs.bot-compute.pair', p.version, p.host, p.peer, p.hostNonce, p.peerNonce]));
}

export function pairingFingerprint(pair: Pairing) {
  return createHash('sha256').update(transcript(pair)).digest('hex');
}

/** PC main process only. Only local user actions may begin or confirm, never inbound frames.
 * The first matching host response pins the entire comparison until replaced or expired. */
export class ComputePeerPairing {
  #pending?: { host: string; peerNonce: string; started: number; pair?: Pairing };
  readonly #key: KeyObject;

  constructor(key: KeyObject) { this.#key = key; }

  begin(host: string) {
    const peer = identity(this.#key);
    requireTrust(machineKey.parse(host) !== peer);
    const peerNonce = randomUUID();
    this.#pending = { host, peerNonce, started: Date.now() };
    return { peer, peerNonce };
  }

  #current() {
    const pending = this.#pending;
    requireTrust(pending);
    const age = Date.now() - pending.started;
    if (age < 0 || age >= 5 * 60_000) this.#pending = undefined;
    requireTrust(this.#pending);
    return pending;
  }

  stage(input: unknown) {
    const pair = pairing.parse(input);
    const pending = this.#current();
    requireTrust(!pending.pair && pair.host === pending.host && pair.peer === identity(this.#key)
      && pair.peerNonce === pending.peerNonce);
    pending.pair = pair;
    return pairingFingerprint(pair);
  }

  confirm(pair: Pairing, compared: string) {
    const expected = this.#current().pair;
    requireTrust(expected && transcript(expected).equals(transcript(pair)) && compared === pairingFingerprint(expected));
    this.#pending = undefined;
    return confirmPair(expected, this.#key, compared);
  }
}

function confirmPair(pair: Pairing, key: KeyObject, compared: string) {
  const signer = identity(key);
  requireTrust((signer === pair.peer || signer === pair.host) && compared === pairingFingerprint(pair));
  return sign(null, transcript(pair), key).toString('base64');
}

export function verifyConfirmation(pair: Pairing, signer: string, proof: string) {
  requireTrust(signer === pair.peer || signer === pair.host);
  const key = createPublicKey({ key: Buffer.from(machineKey.parse(signer), 'base64'), type: 'spki', format: 'der' });
  requireTrust(typeof proof === 'string' && proof.length === 88 && verify(null, transcript(pair), key, Buffer.from(proof, 'base64')));
}

const id = startJob.shape.job;
const journal = z.strictObject({
  version: z.literal(1), host: machineKey, enabled: z.boolean(), peers: z.array(machineKey),
  grants: z.array(z.strictObject({ id, peer: machineKey, project: startJob.shape.project, checkout: z.string().min(1).max(4096) })),
  jobs: z.array(z.strictObject({ start: startJob, receipt: id, seq: z.int().nonnegative(),
    pending: z.array(id), issued: z.array(id) })),
});
type Journal = z.infer<typeof journal>;
export type Admission = { reply?: ComputeReply; effect?: ComputeRequest & { checkout: string } };

/** Main-only transaction model. Load from trusted local storage, mutate under one writer,
 * commit snapshot + effects together BEFORE releasing replies. Pending pairing dies on restart. */
export class ComputeHost {
  private readonly state: Journal;
  private pending?: Pairing;

  constructor(host: string, stored?: unknown) {
    this.state = journal.parse(stored === undefined
      ? { version: 1, host, enabled: false, peers: [], grants: [], jobs: [] } : stored);
    requireTrust(this.state.host === host);
  }

  snapshot(): Journal { return structuredClone(this.state); }
  enable() { this.state.enabled = true; }
  disable() {
    this.state.enabled = false;
    this.pending = undefined;
    this.state.grants = [];
  }

  begin(peer: string, peerNonce: string): Pairing {
    this.pending = pairing.parse({ version: 1, host: this.state.host, peer, peerNonce, hostNonce: randomUUID() });
    return { ...this.pending };
  }

  accept(pair: Pairing, peerProof: string, localKey: KeyObject, compared: string) {
    requireTrust(this.state.enabled && this.pending && pairingFingerprint(this.pending) === pairingFingerprint(pair));
    requireTrust(identity(localKey) === this.state.host && !this.state.peers.includes(pair.peer));
    verifyConfirmation(pair, pair.peer, peerProof);
    const proof = confirmPair(pair, localKey, compared);
    this.pending = undefined;
    this.state.peers.push(pair.peer);
    return proof;
  }

  unpair(peer: string) {
    if (this.pending?.peer === peer) this.pending = undefined;
    this.state.peers = this.state.peers.filter(key => key !== peer);
    this.state.grants = this.state.grants.filter(g => g.peer !== peer);
  }

  grant(peer: string, project: string, checkout: string) {
    requireTrust(this.state.enabled && this.state.peers.includes(peer));
    const grant = journal.shape.grants.element.parse({ id: randomUUID(), peer, project, checkout });
    requireTrust(!this.state.grants.some(g => g.peer === peer && g.project === grant.project));
    this.state.grants.push(grant);
    return grant.id;
  }

  revoke(grant: string) { this.state.grants = this.state.grants.filter(g => g.id !== grant); }

  authorize(peer: string, grant: string) {
    const link = this.state.grants.find(g => g.id === grant && g.peer === peer);
    requireTrust(this.state.enabled && this.state.peers.includes(peer) && link);
    return { ...link };
  }

  awaitApproval(job: string, approval: string) {
    const record = this.state.jobs.find(j => j.start.job === job);
    requireTrust(record && !record.issued.includes(id.parse(approval)));
    this.authorize(record.start.peer, record.start.grant);
    record.issued.push(approval);
    record.pending.push(approval);
  }

  // Both local and remote decisions consume the same immutable approval ID.
  resolveApproval(job: string, approval: string) {
    const record = this.state.jobs.find(j => j.start.job === job);
    requireTrust(record && record.pending.includes(approval));
    record.pending = record.pending.filter(value => value !== approval);
  }

  receive(authenticatedPeer: string, raw: unknown): Admission {
    const request = computeRequest.parse(raw);
    const { version, host, peer, grant, job } = request;
    requireTrust(host === this.state.host && peer === authenticatedPeer);
    const { project, checkout } = this.authorize(peer, grant);
    const scope = { version, host, peer, grant, job };
    const record = this.state.jobs.find(j => j.start.job === job);
    const effect = { ...request, checkout };
    if (request.kind === 'start') {
      requireTrust(request.project === project);
      if (record) {
        requireTrust(JSON.stringify(record.start) === JSON.stringify(request));
        return { reply: { ...scope, kind: 'accepted', receipt: record.receipt } };
      }
      const receipt = randomUUID();
      this.state.jobs.push({ start: request, receipt, seq: 0, pending: [], issued: [] });
      return { reply: { ...scope, kind: 'accepted', receipt }, effect };
    }
    requireTrust(record && record.start.peer === peer && record.start.grant === grant);
    if (request.kind === 'resume') return { effect };
    requireTrust(request.seq === record.seq + 1);
    if (request.kind === 'answer') this.resolveApproval(job, request.approval);
    record.seq = request.seq;
    return { reply: { ...scope, kind: 'applied', seq: request.seq }, effect };
  }
}
