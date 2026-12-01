import fc from 'fast-check';
import { expect, it } from 'vitest';
import {
  consumeSocketTicket, issueAccessToken, issueChallenge, issueSocketTicket, PairError,
  registerWebDevice, revokeDevice,
} from '../relay/src/devices';
import type { RelayStore } from '../relay/src/storage';
import { generateIdentity, publicOf, sign, tokenProofPayload } from '../src/shared/crypto';
import { memStore } from './fake-relay';

const T0 = 1_700_000_000_000;
const step = fc.constantFrom(
  'challenge', 'redeem challenge', 'redeem challenge concurrently',
  'issue ticket', 'consume ticket', 'consume ticket concurrently',
  'revoke', 'revoke before challenge commit', 'revoke before ticket issue commit',
  'revoke before ticket consume commit',
);

/** Hold an operation at the storage boundary, without holding a transaction open. */
async function revokeBeforeCommit(
  store: RelayStore, work: (paused: RelayStore) => Promise<unknown>, revoke: () => Promise<void>,
) {
  let arrived!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { arrived = resolve; });
  const resume = new Promise<void>((resolve) => { release = resolve; });
  const paused: RelayStore = {
    ...store,
    transaction: async (transact) => {
      arrived();
      await resume;
      return store.transaction(transact);
    },
  };
  const settled = Promise.allSettled([work(paused)]);
  try {
    expect(await Promise.race([reached.then(() => 'transaction'), settled.then(() => 'settled')])).toBe('transaction');
    await revoke();
  } finally {
    release();
    await settled;
  }
  return settled;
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

it('L3: relay device credentials are single-use and revocation closes admission', async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 24 }), async (steps) => {
    const store = memStore();
    const identity = await generateIdentity();
    const accountId = 'formal-test';
    const { deviceId, webToken } = await registerWebDevice(store, {
      accountId, name: 'test browser', platform: 'web', pub: publicOf(identity),
    }, T0);
    const device = { accountId, deviceId };
    const refresh = { ...device, token: webToken };

    // The model tracks whether a fresh capability is available; it never reads storage.
    let live = true;
    let pendingChallenge = false;
    let pendingTicket = false;
    // Keep the latest fixture inputs even after redemption or revocation.
    let proof: { challenge: string; signature: string } | undefined;
    let access: string | undefined;
    let ticket: string | undefined;
    const revoke = async () => {
      await revokeDevice(store, accountId, deviceId);
      live = false;
    };

    for (const [index, action] of steps.entries()) {
      const now = T0 + index + 1;
      const label = `step ${index}: ${action}`;
      switch (action) {
        case 'challenge': {
          const [issued] = checkSuccesses(await Promise.allSettled([issueChallenge(store, refresh, now)]), Number(live), label);
          if (issued) {
            const { challenge } = issued;
            proof = { challenge, signature: await sign(identity, tokenProofPayload(deviceId, challenge)) };
            pendingChallenge = true;
          }
          break;
        }
        case 'redeem challenge':
        case 'redeem challenge concurrently':
        case 'revoke before challenge commit': {
          if (!proof) break;
          const input = { ...refresh, ...proof };
          const redeem = (target: RelayStore) => issueAccessToken(target, input, now);
          if (action === 'revoke before challenge commit') {
            if (live && pendingChallenge) checkSuccesses(await revokeBeforeCommit(store, redeem, revoke), 0, label);
          } else {
            const calls = action === 'redeem challenge' ? [redeem(store)] : [redeem(store), redeem(store)];
            const [issued] = checkSuccesses(await Promise.allSettled(calls), Number(live && pendingChallenge), label);
            pendingChallenge = false;
            if (issued) access = issued.accessToken;
          }
          break;
        }
        case 'issue ticket':
        case 'revoke before ticket issue commit': {
          if (access === undefined) break;
          const input = { ...device, token: access };
          const issue = (target: RelayStore) => issueSocketTicket(target, input, now);
          if (action === 'revoke before ticket issue commit') {
            if (live) checkSuccesses(await revokeBeforeCommit(store, issue, revoke), 0, label);
          } else {
            const [issued] = checkSuccesses(await Promise.allSettled([issue(store)]), Number(live), label);
            if (issued) {
              ticket = issued.ticket;
              pendingTicket = true;
            }
          }
          break;
        }
        case 'consume ticket':
        case 'consume ticket concurrently':
        case 'revoke before ticket consume commit': {
          if (ticket === undefined) break;
          const input = { ...device, ticket };
          const consume = (target: RelayStore) => consumeSocketTicket(target, input, now);
          if (action === 'revoke before ticket consume commit') {
            if (live && pendingTicket) checkSuccesses(await revokeBeforeCommit(store, consume, revoke), 0, label);
          } else {
            const calls = action === 'consume ticket' ? [consume(store)] : [consume(store), consume(store)];
            checkSuccesses(await Promise.allSettled(calls), Number(live && pendingTicket), label);
            pendingTicket = false;
          }
          break;
        }
        case 'revoke':
          await revoke();
          break;
      }
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[[
      'challenge', 'redeem challenge concurrently', 'redeem challenge',
      'issue ticket', 'consume ticket concurrently', 'consume ticket',
      'challenge', 'issue ticket', 'revoke before challenge commit',
      'redeem challenge', 'issue ticket', 'consume ticket',
    ]]],
  });
}, 15_000);
