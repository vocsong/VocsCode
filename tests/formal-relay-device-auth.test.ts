/**
 * L3 formal checks for relay device credentials: bounded fast-check models, not exhaustive proof.
 * Single use: each challenge and socket ticket redeems at most once. Not covered: `revokeAllExcept`,
 * `verifyAccessToken`, invalid proofs, expiry, credential rotation, pairing and enrollment
 * (including `withStoreKeyLock`), route dispatch.
 * Revocation: once `revokeDevice` resolves, no issuance, verification or ticket use for that device
 * succeeds, and an in-flight admission cannot recreate the record. Not covered: `revokeAllExcept`,
 * races on the read-only verification path, host cascades, expiry and rotation as properties,
 * route and socket handling.
 * Neither check covers workerd storage semantics.
 */
import fc from 'fast-check';
import { expect, it } from 'vitest';
import {
  consumeSocketTicket, deviceKey, issueAccessToken, issueChallenge, issueSocketTicket, PairError,
  registerWebDevice, revokeDevice, verifyAccessToken,
} from '../relay/src/devices';
import type { RelayStore } from '../relay/src/storage';
import { generateIdentity, publicOf, sign, tokenProofPayload } from '../src/shared/crypto';
import { memStore } from './fake-relay';

const T0 = 1_700_000_000_000;
const maxSteps = 24;
const step = fc.oneof(
  fc.constantFrom(
    'challenge', 'redeem challenge', 'redeem challenge concurrently',
    'issue ticket', 'consume ticket', 'consume ticket concurrently',
  ),
  fc.tuple(fc.constantFrom('resubmit proof', 'resubmit ticket'), fc.nat(maxSteps - 1)),
);

async function browserFixture() {
  const store = memStore();
  const identity = await generateIdentity();
  const accountId = 'formal-test';
  const { deviceId, webToken } = await registerWebDevice(store, {
    accountId, name: 'test browser', platform: 'web', pub: publicOf(identity),
  }, T0);
  const device = { accountId, deviceId };
  const refresh = { ...device, token: webToken };
  const proofFor = async (challenge: string) => ({
    ...refresh, challenge, signature: await sign(identity, tokenProofPayload(deviceId, challenge)),
  });
  return { store, device, refresh, proofFor };
}

function checkSuccesses<T>(results: PromiseSettledResult<T>[], expected: number, label: string): T[] {
  const values: T[] = [];
  for (const result of results) {
    if (result.status === 'fulfilled') values.push(result.value);
    else expect(result.reason, label).toBeInstanceOf(PairError);
  }
  expect(values.length, label).toBe(expected);
  return values;
}

it('L3: relay device challenges and socket tickets are single-use', async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: maxSteps }), async (steps) => {
    const { store, device, refresh, proofFor } = await browserFixture();

    const proofs: Awaited<ReturnType<typeof proofFor>>[] = [];
    const tickets: string[] = [];
    // The model tracks the current unredeemed issuance index, never reading relay storage.
    let pendingProof: number | undefined;
    let pendingTicket: number | undefined;
    let access: string | undefined;

    for (const [index, command] of steps.entries()) {
      const [action, slot] = typeof command === 'string' ? [command] as const : command;
      const now = T0 + index + 1;
      const label = `step ${index}: ${action}`;
      switch (action) {
        case 'challenge': {
          const { challenge } = await issueChallenge(store, refresh, now);
          pendingProof = proofs.push(await proofFor(challenge)) - 1;
          break;
        }
        case 'redeem challenge':
        case 'redeem challenge concurrently':
        case 'resubmit proof': {
          if (proofs.length === 0) break;
          // Wrap generated slots so every resubmission selects an issued credential.
          const selected = slot === undefined ? proofs.length - 1 : slot % proofs.length;
          const input = proofs[selected]!;
          const expected = selected === pendingProof;
          const redeem = () => issueAccessToken(store, input, now);
          const calls = action === 'redeem challenge concurrently' ? [redeem(), redeem()] : [redeem()];
          const [issued] = checkSuccesses(await Promise.allSettled(calls), Number(expected), `${label} [${selected}]`);
          if (expected) pendingProof = undefined;
          if (issued) access = issued.accessToken;
          break;
        }
        case 'issue ticket': {
          if (access === undefined) break;
          const { ticket } = await issueSocketTicket(store, { ...device, token: access }, now);
          pendingTicket = tickets.push(ticket) - 1;
          break;
        }
        case 'consume ticket':
        case 'consume ticket concurrently':
        case 'resubmit ticket': {
          if (tickets.length === 0) break;
          const selected = slot === undefined ? tickets.length - 1 : slot % tickets.length;
          const input = { ...device, ticket: tickets[selected]! };
          const expected = selected === pendingTicket;
          const consume = () => consumeSocketTicket(store, input, now);
          const calls = action === 'consume ticket concurrently' ? [consume(), consume()] : [consume()];
          checkSuccesses(await Promise.allSettled(calls), Number(expected), `${label} [${selected}]`);
          if (expected) pendingTicket = undefined;
          break;
        }
      }
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [
      [['challenge', 'challenge', ['resubmit proof', 0]]],
      [['challenge', 'redeem challenge', 'issue ticket', 'issue ticket', ['resubmit ticket', 0]]],
      [[
        'challenge', 'redeem challenge concurrently', 'redeem challenge',
        'challenge', 'challenge', ['resubmit proof', 0], ['resubmit proof', 1], ['resubmit proof', 2],
        'issue ticket', 'consume ticket concurrently', 'consume ticket',
        'issue ticket', 'issue ticket', ['resubmit ticket', 0], ['resubmit ticket', 1], ['resubmit ticket', 2],
      ]],
    ],
  });
}, 15_000);

const admissions = ['issue access token', 'issue ticket', 'consume ticket', 'issue challenge', 'verify access token'] as const;
type Admission = typeof admissions[number];
const revocationPhases = ['before transaction', 'open transaction', 'after commit'] as const;
type RevocationPhase = typeof revocationPhases[number];

/** Pause only the admission's view of memStore. The revoker uses the same underlying store. */
async function revokeDuringAdmission<T>(
  store: RelayStore, phase: RevocationPhase, work: (paused: RelayStore) => Promise<T>,
  revoke: (target: RelayStore) => Promise<void>, label: string,
): Promise<PromiseSettledResult<T>[]> {
  const pausedAt = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const pause = async () => {
    pausedAt.resolve();
    await resume.promise;
  };
  const paused: RelayStore = {
    ...store,
    transaction: async (transact) => {
      if (phase === 'before transaction') await pause();
      const result = await store.transaction(async (tx) => {
        const value = await transact(tx);
        if (phase === 'open transaction') await pause();
        return value;
      });
      // memStore has already published the staged writes and released its transaction lock.
      if (phase === 'after commit') await pause();
      return result;
    },
  };
  const settled = Promise.allSettled([work(paused)]);
  const revokeEnteredTransaction = Promise.withResolvers<void>();
  const revoker: RelayStore = {
    ...store,
    transaction: (transact) => {
      revokeEnteredTransaction.resolve();
      return store.transaction(transact);
    },
  };
  let revocation: Promise<void> | undefined;
  try {
    expect(await Promise.race([
      pausedAt.promise.then(() => 'paused'), settled.then(() => 'settled'),
    ]), label).toBe('paused');
    revocation = revoke(revoker);
    if (phase === 'open transaction') {
      // A transactional revoke queues behind this commit. A direct revoke can finish now;
      // keep the snapshot open until then so any subsequent resurrection is observable.
      await Promise.race([revokeEnteredTransaction.promise, revocation]);
    } else {
      await revocation;
    }
  } finally {
    resume.resolve();
    await Promise.all([settled, revocation]);
  }
  return settled;
}

it('L3: relay device revocation is final', async () => {
  const admission = fc.constantFrom(...admissions);
  const schedule = fc.option(fc.tuple(fc.constantFrom(...revocationPhases), admission), { nil: 'serial' as const });
  await fc.assert(fc.asyncProperty(schedule, fc.array(admission, { maxLength: 20 }), async (race, retries) => {
    const { store, device, refresh, proofFor } = await browserFixture();
    const { accountId, deviceId } = device;
    // Age lastSeen past its one-minute write threshold only for verify races. The access
    // grant stays live, though the unrelated ticket expires. Keep the signed challenge fresh.
    const raceAt = T0 + (race !== 'serial' && race[1] === 'verify access token' ? 60_005 : 5);
    const initial = await issueChallenge(store, refresh, T0 + 1);
    let { accessToken } = await issueAccessToken(store, await proofFor(initial.challenge), T0 + 2);
    let { ticket } = await issueSocketTicket(store, { ...device, token: accessToken }, T0 + 3);
    const pending = await issueChallenge(store, refresh, raceAt - 1);
    let proof = await proofFor(pending.challenge);

    // The schedule determines which side of revocation the admission commits on; storage
    // is observed only to assert that a revoked device is absent, never to set expectations.
    const label = race === 'serial' ? 'serial revoke' : `revoke ${race[0]}: ${race[1]}`;
    const expectAbsent = async (when: string) => {
      const present = (await store.get(deviceKey(accountId, deviceId))) !== undefined;
      expect(present, `${label}: ${when}: device record must be absent`).toBe(false);
    };
    const revoke = async (target: RelayStore) => {
      await revokeDevice(target, accountId, deviceId);
      await expectAbsent('on revoke resolution');
    };
    const admit = async (target: RelayStore, operation: Admission, now: number): Promise<string> => {
      switch (operation) {
        case 'issue access token': return (await issueAccessToken(target, proof, now)).accessToken;
        case 'issue ticket': return (await issueSocketTicket(target, { ...device, token: accessToken }, now)).ticket;
        case 'consume ticket': return consumeSocketTicket(target, { ...device, ticket }, now);
        case 'issue challenge': return (await issueChallenge(target, refresh, now)).challenge;
        case 'verify access token': {
          const verified = await verifyAccessToken(target, { ...device, token: accessToken }, now);
          expect(verified.lastSeen, label).toBe(now);
          return verified.deviceId;
        }
      }
    };

    if (race === 'serial') {
      await revoke(store);
    } else {
      const [phase, operation] = race;
      const results = await revokeDuringAdmission(store, phase, (target) => admit(target, operation, raceAt), revoke, label);
      // An admission that committed first may return late, but its credentials must be dead.
      const [value] = checkSuccesses(results, Number(phase !== 'before transaction'), label);
      if (value !== undefined && operation === 'issue access token') accessToken = value;
      if (value !== undefined && operation === 'issue ticket') ticket = value;
      if (value !== undefined && operation === 'issue challenge') proof = await proofFor(value);
    }
    await expectAbsent('after in-flight calls settled');

    // Always probe all admission APIs, even when the generated retry sequence shrinks to [].
    const probes = [...retries, ...admissions];
    for (const [index, operation] of probes.entries()) {
      const when = `retry ${index}: ${operation}`;
      checkSuccesses(await Promise.allSettled([admit(store, operation, raceAt + 1 + index)]), 0, `${label}: ${when}`);
      await expectAbsent(when);
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [
      [['after commit', 'issue access token'], ['issue ticket']],
      [['before transaction', 'issue challenge'], []],
      [['open transaction', 'issue challenge'], []],
      [['after commit', 'issue challenge'], []],
      [['before transaction', 'verify access token'], []],
      [['open transaction', 'verify access token'], []],
      [['after commit', 'verify access token'], []],
    ],
  });
}, 15_000);
