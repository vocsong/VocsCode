import fc from 'fast-check';
import { expect, it } from 'vitest';
import {
  consumeSocketTicket, deviceKey, issueAccessToken, issueChallenge, issueSocketTicket, PairError,
  registerWebDevice, revokeDevice,
} from '../relay/src/devices';
import type { RelayStore } from '../relay/src/storage';
import { generateIdentity, publicOf, sign, tokenProofPayload } from '../src/shared/crypto';
import { memStore } from './fake-relay';

const T0 = 1_700_000_000_000;
const step = fc.constantFrom(
  'challenge', 'redeem challenge', 'redeem challenge concurrently',
  'issue ticket', 'consume ticket', 'consume ticket concurrently',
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
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
    const { store, device, refresh, proofFor } = await browserFixture();

    // The model tracks whether a fresh capability is available; it never reads storage.
    let pendingChallenge = false;
    let pendingTicket = false;
    // Keep the latest inputs after redemption so subsequent attempts actually replay them.
    let proof: Awaited<ReturnType<typeof proofFor>> | undefined;
    let access: string | undefined;
    let ticket: string | undefined;

    for (const [index, action] of steps.entries()) {
      const now = T0 + index + 1;
      const label = `step ${index}: ${action}`;
      switch (action) {
        case 'challenge': {
          const { challenge } = await issueChallenge(store, refresh, now);
          proof = await proofFor(challenge);
          pendingChallenge = true;
          break;
        }
        case 'redeem challenge':
        case 'redeem challenge concurrently': {
          if (!proof) break;
          const input = proof;
          const redeem = () => issueAccessToken(store, input, now);
          const calls = action === 'redeem challenge' ? [redeem()] : [redeem(), redeem()];
          const [issued] = checkSuccesses(await Promise.allSettled(calls), Number(pendingChallenge), label);
          pendingChallenge = false;
          if (issued) access = issued.accessToken;
          break;
        }
        case 'issue ticket': {
          if (access === undefined) break;
          ({ ticket } = await issueSocketTicket(store, { ...device, token: access }, now));
          pendingTicket = true;
          break;
        }
        case 'consume ticket':
        case 'consume ticket concurrently': {
          if (ticket === undefined) break;
          const input = { ...device, ticket };
          const consume = () => consumeSocketTicket(store, input, now);
          const calls = action === 'consume ticket' ? [consume()] : [consume(), consume()];
          checkSuccesses(await Promise.allSettled(calls), Number(pendingTicket), label);
          pendingTicket = false;
          break;
        }
      }
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[[
      'challenge', 'redeem challenge concurrently', 'redeem challenge',
      'issue ticket', 'consume ticket concurrently', 'consume ticket',
    ]]],
  });
}, 15_000);

const admissions = ['issue access token', 'issue ticket', 'consume ticket'] as const;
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
    // Begin with a live access grant, a pending ticket and a separate unspent signed challenge.
    const initial = await issueChallenge(store, refresh, T0 + 1);
    let { accessToken } = await issueAccessToken(store, await proofFor(initial.challenge), T0 + 2);
    let { ticket } = await issueSocketTicket(store, { ...device, token: accessToken }, T0 + 3);
    const pending = await issueChallenge(store, refresh, T0 + 4);
    const proof = await proofFor(pending.challenge);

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
      }
    };

    if (race === 'serial') {
      await revoke(store);
    } else {
      const [phase, operation] = race;
      const results = await revokeDuringAdmission(store, phase, (target) => admit(target, operation, T0 + 5), revoke, label);
      // An admission that committed first may return late, but its credentials must be dead.
      const [value] = checkSuccesses(results, Number(phase !== 'before transaction'), label);
      if (value !== undefined && operation === 'issue access token') accessToken = value;
      if (value !== undefined && operation === 'issue ticket') ticket = value;
    }
    await expectAbsent('after in-flight calls settled');

    // Always probe all admission APIs, even when the generated retry sequence shrinks to [].
    const probes = [...retries, ...admissions];
    for (const [index, operation] of probes.entries()) {
      const when = `retry ${index}: ${operation}`;
      checkSuccesses(await Promise.allSettled([admit(store, operation, T0 + 6 + index)]), 0, `${label}: ${when}`);
      await expectAbsent(when);
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[['after commit', 'issue access token'], ['issue ticket']]],
  });
}, 15_000);
