import fc from 'fast-check';
import { beforeAll, expect, it } from 'vitest';
import { listDevices, PairError, registerHostDevice, registerWebDevice } from '../relay/src/devices';
import { claimPairing, pollPairing, requestPairing, resolvePairing, startPairing } from '../relay/src/pairing';
import { generateIdentity, pairingDecisionPayload, publicOf, sign, type Identity } from '../src/shared/crypto';
import { memStore } from './fake-relay';

// Protocol limits, deliberately not read from the implementation under test.
const TTL = 5 * 60_000;
const WEB_CAP = 10;
const HOST_CAP = 5;
const accountId = 'formal';
const hostInfo = { accountId, name: 'desktop', platform: 'test' };
let enrolled: Identity;
let fresh: Identity;
let browser: Identity;
beforeAll(async () => {
  [enrolled, fresh, browser] = await Promise.all([generateIdentity(), generateIdentity(), generateIdentity()]);
});

type Attempt = {
  code: string;
  host: Identity;
  deadline: number;
  pollToken?: string;
  decision?: 'deny' | 'approve';
  receipt?: { deviceId: string; deadline: number };
};

// Only documented protocol refusals count as a blocked operation. Let unexpected failures escape.
async function outcome<T>(op: Promise<T>): Promise<T | null> {
  try {
    return await op;
  } catch (error) {
    if (!(error instanceof PairError)) throw error;
    return null;
  }
}

it('L3: relay pairing consumes a decision once, never approves a denial or expiry, and respects both caps', async () => {
  const action = fc.constantFrom('start', 'request', 'claim', 'poll', 'approve', 'deny', 'replay', 'race', 'expiry race', 'expire');
  const step = fc.tuple(action, fc.integer({ min: 0, max: 2 }));
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(step, { maxLength: 32 }), async (fullHosts, steps) => {
    const base = memStore();
    let beforeTransaction: (() => Promise<void>) | undefined;
    const store: typeof base = {
      ...base,
      transaction: async (work) => {
        const pause = beforeTransaction;
        beforeTransaction = undefined;
        if (pause) await pause();
        return base.transaction(work);
      }
    };
    let now = 1_700_000_000_000;
    const webPub = publicOf(browser);
    const web = { webName: 'browser', webPlatform: 'test', webPub };
    const known = await registerHostDevice(store, { ...hostInfo, pub: publicOf(enrolled) }, now);
    const hosts = new Set([known.deviceId]);
    const webs = new Set<string>();
    for (let i = 1; fullHosts && i < HOST_CAP; i++) {
      const { deviceId } = await registerHostDevice(store, { ...hostInfo, deviceId: `h_fixture_${i}`, pub: publicOf(enrolled) }, now);
      hosts.add(deviceId);
    }
    // Two free slots: a replay can fail independently of the cap, then rivals race for the last slot.
    for (let i = 0; i < WEB_CAP - 2; i++) {
      const { deviceId } = await registerWebDevice(store, { ...hostInfo, deviceId: `w_fixture_${i}`, pub: webPub, hostDeviceId: known.deviceId }, now);
      webs.add(deviceId);
    }
    const slots = new Map<number, Attempt>();
    let newHostId: string | undefined;
    const canDecide = (pair: Attempt) => !!pair.pollToken && !pair.decision && now < pair.deadline;
    const canApprove = (pair: Attempt) => canDecide(pair) && webs.size < WEB_CAP &&
      (pair.host === enrolled || newHostId !== undefined || hosts.size < HOST_CAP);
    const signed = async (pair: Attempt, decision: 'approve' | 'deny') => ({
      code: pair.code, decision,
      signature: await sign(pair.host, pairingDecisionPayload(pair.code, decision, webPub))
    });
    const poll = (pair: Attempt) => outcome(pollPairing(store, pair.code, pair.pollToken ?? '', now));

    for (const [index, [op, slot]] of steps.entries()) {
      const where = `step ${index}: ${op} (${slot})`;
      const pair = slots.get(slot);
      if (op === 'start') {
        const { code } = await startPairing(store, { accountId, hostName: hostInfo.name, hostPlatform: hostInfo.platform, hostPub: publicOf(fresh) }, now);
        slots.set(slot, { code, host: fresh, deadline: now + TTL });
      } else if (op === 'request') {
        const result = await outcome(requestPairing(store, { ...web, accountId, hostDeviceId: known.deviceId }, now));
        expect(result !== null, where).toBe(webs.size < WEB_CAP);
        if (result) slots.set(slot, { code: result.code, host: enrolled, deadline: now + TTL, pollToken: result.pollToken });
      } else if (op === 'expire') {
        now += TTL;
      } else if (pair && op === 'claim') {
        const result = await outcome(claimPairing(store, { ...web, code: pair.code }, now));
        expect(result !== null, where).toBe(!pair.pollToken && now < pair.deadline && webs.size < WEB_CAP);
        if (result) pair.pollToken = result.pollToken;
      } else if (pair && op === 'poll') {
        const result = await poll(pair);
        if (!pair.pollToken) expect(result, where).toBeNull();
        else if (now >= (pair.receipt?.deadline ?? pair.deadline)) {
          expect([null, 'expired'], where).toContain(result?.status ?? null);
        } else if (pair.receipt) {
          expect(result, where).toMatchObject({ status: 'approved', webDeviceId: pair.receipt.deviceId });
        } else {
          expect(result?.status, where).toBe(pair.decision === 'deny' ? 'denied' : 'claimed');
        }
      } else if (pair && op === 'deny') {
        const expected = canDecide(pair);
        const result = await outcome(resolvePairing(store, await signed(pair, 'deny'), now));
        expect(result, where).toEqual(expected ? { denied: true } : null);
        if (expected) pair.decision = 'deny';
      } else if (pair && op === 'expiry race' && canApprove(pair)) {
        const decision = await signed(pair, 'approve');
        // Let a poll observe expiry after verification but before the mint transaction.
        beforeTransaction = async () => {
          now = pair.deadline;
          expect((await poll(pair))?.status, where).toBe('expired');
        };
        expect(await outcome(resolvePairing(store, decision, now)), where).toBeNull();
        expect(beforeTransaction, where).toBeUndefined();
      } else if (pair && (op === 'approve' || op === 'replay' || op === 'race')) {
        const rival = slots.get((slot + 1) % 3);
        const attempts = op === 'replay' ? [pair, pair] : op === 'race' && rival ? [pair, rival] : [pair];
        const eligible = new Set(attempts.filter(canApprove));
        const expected = Math.min(WEB_CAP - webs.size, eligible.size);
        const inputs = await Promise.all(attempts.map((candidate) => signed(candidate, 'approve')));
        const results = await Promise.all(inputs.map((input) => outcome(resolvePairing(store, input, now))));
        expect(results.filter(Boolean), where).toHaveLength(expected);
        for (const [i, result] of results.entries()) {
          if (!result) continue;
          const candidate = attempts[i];
          expect(candidate && eligible.delete(candidate), where).toBe(true);
          if (!candidate || 'denied' in result) throw new Error(`${where}: expected an approval`);
          expect(webs.has(result.webDeviceId), where).toBe(false);
          if (candidate.host === enrolled) expect(result.hostDeviceId, where).toBe(known.deviceId);
          else if (newHostId) expect(result.hostDeviceId, where).toBe(newHostId);
          else {
            expect(hosts.has(result.hostDeviceId), where).toBe(false);
            newHostId = result.hostDeviceId;
            hosts.add(newHostId);
          }
          webs.add(result.webDeviceId);
          candidate.decision = 'approve';
          candidate.receipt = { deviceId: result.webDeviceId, deadline: now + TTL };
        }
      }
      const devices = await listDevices(store, accountId);
      for (const [kind, ids, cap] of [['host', hosts, HOST_CAP], ['web', webs, WEB_CAP]] as const) {
        const actual = devices.filter((d) => d.kind === kind).map((d) => d.deviceId);
        expect(actual.length, where).toBeLessThanOrEqual(cap);
        expect(new Set(actual), where).toEqual(ids);
      }
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[false, [
      ['start', 0], ['claim', 0], ['deny', 0], ['approve', 0], ['poll', 0],
      ['start', 1], ['claim', 1], ['expiry race', 1], ['approve', 1],
      ['start', 2], ['claim', 2], ['replay', 2], ['poll', 2],
      ['request', 0], ['request', 1], ['race', 0], ['replay', 0], ['replay', 1], ['poll', 0], ['poll', 1],
    ]]],
  });
}, 15_000);
