/**
 * L3 formal check (bounded fast-check model, not exhaustive proof): a relay pairing consumes a human
 * decision at most once, a Deny signature never becomes an approval, a denied or expired claim is
 * never approved, and the per-account browser and desktop caps hold.
 * Not covered: other signature substitutions or malformed signatures, poll-token theft or
 * credential decryption, arbitrary await schedules, multiple accounts, desktop decision handling,
 * HTTP and socket routing, revocation, Durable Object storage semantics.
 */
import fc from 'fast-check';
import { beforeAll, expect, it } from 'vitest';
import { listDevices, PairError, registerHostDevice, registerWebDevice } from '../relay/src/devices';
import { claimPairing, pollPairing, requestPairing, resolvePairing, startPairing, type PairingApproval } from '../relay/src/pairing';
import { generateIdentity, pairingDecisionPayload, publicOf, sign, type Identity } from '../src/shared/crypto';
import { memStore } from './fake-relay';

// Protocol limits, deliberately not read from the implementation under test.
const TTL = 5 * 60_000;
const WEB_CAP = 10;
const HOST_CAP = 5;
const SLOT_COUNT = 3;
const accountId = 'formal';
const hostInfo = { accountId, name: 'desktop', platform: 'test' };
let enrolled: Identity;
let browser: Identity;
let freshHosts: Identity[];
let fixtureHosts: Identity[];
beforeAll(async () => {
  [enrolled, browser, ...freshHosts] = await Promise.all([
    generateIdentity(), generateIdentity(), ...Array.from({ length: SLOT_COUNT }, () => generateIdentity())
  ]);
  fixtureHosts = await Promise.all(Array.from({ length: HOST_CAP - 1 }, () => generateIdentity()));
});

type Decision = 'deny' | 'approve';

type Attempt = {
  code: string;
  host: Identity;
  deadline: number;
  pollToken?: string;
  decision?: Decision;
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
  const action = fc.constantFrom('start', 'request', 'claim', 'poll', 'approve', 'deny', 'flip deny', 'replay',
    'deny ∥ approve', 'approve ∥ deny', 'race', 'expiry race', 'expire');
  const step = fc.tuple(action, fc.integer({ min: 0, max: SLOT_COUNT - 1 }));
  const initialHosts = fc.constantFrom(1, HOST_CAP - 1, HOST_CAP);
  await fc.assert(fc.asyncProperty(initialHosts, fc.array(step, { maxLength: 32 }), async (hostCount, steps) => {
    const base = memStore();
    let beforeTransaction: (() => Promise<void>) | undefined;
    let duringTransaction: (() => void) | undefined;
    const store: typeof base = {
      ...base,
      transaction: async (work) => {
        const pause = beforeTransaction;
        beforeTransaction = undefined;
        if (pause) await pause();
        return base.transaction((tx) => {
          const result = work(tx);
          const notify = duringTransaction;
          duringTransaction = undefined;
          notify?.();
          return result;
        });
      }
    };
    let now = 1_700_000_000_000;
    const webPub = publicOf(browser);
    const web = { webName: 'browser', webPlatform: 'test', webPub };
    const known = await registerHostDevice(store, { ...hostInfo, pub: publicOf(enrolled) }, now);
    const hosts = new Map([[enrolled, known.deviceId]]);
    const webs = new Set<string>();
    for (const [i, host] of fixtureHosts.slice(0, hostCount - 1).entries()) {
      const { deviceId } = await registerHostDevice(store, { ...hostInfo, deviceId: `h_fixture_${i}`, pub: publicOf(host) }, now);
      hosts.set(host, deviceId);
    }
    // Two free slots: a replay can fail independently of the cap, then rivals race for the last slot.
    for (let i = 0; i < WEB_CAP - 2; i++) {
      const { deviceId } = await registerWebDevice(store, { ...hostInfo, deviceId: `w_fixture_${i}`, pub: webPub, hostDeviceId: known.deviceId }, now);
      webs.add(deviceId);
    }
    const slots = new Map<number, Attempt>();
    const canDecide = (pair: Attempt) => !!pair.pollToken && !pair.decision && now < pair.deadline;
    const canApprove = (pair: Attempt) => canDecide(pair) && webs.size < WEB_CAP &&
      (hosts.has(pair.host) || hosts.size < HOST_CAP);
    const signed = async (pair: Attempt, decision: Decision, signedDecision = decision) => ({
      code: pair.code, decision,
      signature: await sign(pair.host, pairingDecisionPayload(pair.code, signedDecision, webPub))
    });
    const poll = (pair: Attempt) => outcome(pollPairing(store, pair.code, pair.pollToken ?? '', now));
    const recordApproval = (pair: Attempt, result: PairingApproval, where: string) => {
      expect(webs.has(result.webDeviceId), where).toBe(false);
      const existingHostId = hosts.get(pair.host);
      if (existingHostId) expect(result.hostDeviceId, where).toBe(existingHostId);
      else {
        expect([...hosts.values()], where).not.toContain(result.hostDeviceId);
        hosts.set(pair.host, result.hostDeviceId);
      }
      webs.add(result.webDeviceId);
      pair.decision = 'approve';
      pair.receipt = { deviceId: result.webDeviceId, deadline: now + TTL };
    };

    for (const [index, [op, slot]] of steps.entries()) {
      const where = `step ${index}: ${op} (${slot})`;
      const pair = slots.get(slot);
      if (op === 'start') {
        const host = freshHosts[slot];
        const { code } = await startPairing(store, { accountId, hostName: hostInfo.name, hostPlatform: hostInfo.platform, hostPub: publicOf(host) }, now);
        slots.set(slot, { code, host, deadline: now + TTL });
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
      } else if (pair && op === 'flip deny' && canDecide(pair)) {
        const decision = await signed(pair, 'approve', 'deny');
        const result = await resolvePairing(store, decision, now).then(() => 'resolved', (error: unknown) => {
          if (!(error instanceof PairError)) throw error;
          return error.code;
        });
        expect(result, where).toBe('forbidden');
        // A mismatched signature changes neither the decision nor either inventory.
      } else if (pair && op === 'expiry race' && canApprove(pair)) {
        const decision = await signed(pair, 'approve');
        // Let a poll observe expiry after verification but before the mint transaction.
        beforeTransaction = async () => {
          now = pair.deadline;
          expect((await poll(pair))?.status, where).toBe('expired');
        };
        expect(await outcome(resolvePairing(store, decision, now)), where).toBeNull();
        expect(beforeTransaction, where).toBeUndefined();
      } else if (pair && (op === 'deny ∥ approve' || op === 'approve ∥ deny' || op === 'replay') && canApprove(pair)) {
        const firstDecision = op === 'deny ∥ approve' ? 'deny' : 'approve';
        const secondDecision = op === 'approve ∥ deny' ? 'deny' : 'approve';
        const [firstInput, secondInput] = await Promise.all([signed(pair, firstDecision), signed(pair, secondDecision)]);
        const decide = (input: typeof firstInput) => outcome(resolvePairing(store, input, now));
        let results;
        if (firstDecision === 'deny') {
          results = await Promise.all([decide(firstInput), decide(secondInput)]);
        } else {
          // Start the rival while the first approval is awaiting storage in its transaction.
          // Don't await the rival inside the transaction: the per-code lock should queue it.
          const entered = new Promise<void>((resolve) => { duringTransaction = resolve; });
          const first = decide(firstInput);
          const second = Promise.race([entered, first]).then(() => decide(secondInput));
          results = await Promise.all([first, second]);
          expect(duringTransaction, where).toBeUndefined();
        }
        const [winner, loser] = results;
        expect(results.filter(Boolean).length, `${where}: successful decisions`).toBe(1);
        expect(loser, where).toBeNull();
        if (firstDecision === 'deny') {
          expect(winner, where).toEqual({ denied: true });
          pair.decision = 'deny';
          expect((await poll(pair))?.status, where).toBe('denied');
          // Inventory stays unchanged; the assertion below checks both device kinds.
        } else {
          if (!winner || 'denied' in winner) throw new Error(`${where}: expected an approval`);
          recordApproval(pair, winner, where);
          expect(await poll(pair), where).toMatchObject({ status: 'approved', webDeviceId: winner.webDeviceId });
        }
      } else if (pair && (op === 'approve' || op === 'replay' || op === 'race')) {
        const rival = slots.get((slot + 1) % SLOT_COUNT);
        const attempts = op === 'replay' ? [pair, pair] : op === 'race' && rival ? [pair, rival] : [pair];
        const eligible = new Set(attempts.filter(canApprove));
        // After deduping replays, each fresh desktop can have at most one attempt in this batch.
        const newHosts = [...eligible].filter((candidate) => !hosts.has(candidate.host)).length;
        const expected = Math.min(WEB_CAP - webs.size, eligible.size - newHosts + Math.min(HOST_CAP - hosts.size, newHosts));
        const inputs = await Promise.all(attempts.map((candidate) => signed(candidate, 'approve')));
        const results = await Promise.all(inputs.map((input) => outcome(resolvePairing(store, input, now))));
        expect(results.filter(Boolean).length, where).toBe(expected);
        for (const [i, result] of results.entries()) {
          if (!result) continue;
          const candidate = attempts[i];
          expect(candidate && eligible.delete(candidate), where).toBe(true);
          if (!candidate || 'denied' in result) throw new Error(`${where}: expected an approval`);
          recordApproval(candidate, result, where);
        }
      }
      const devices = await listDevices(store, accountId);
      for (const [kind, ids, cap] of [['host', new Set(hosts.values()), HOST_CAP], ['web', webs, WEB_CAP]] as const) {
        const actual = devices.filter((d) => d.kind === kind).map((d) => d.deviceId);
        expect(actual.length, where).toBeLessThanOrEqual(cap);
        expect(new Set(actual), where).toEqual(ids);
      }
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [
      [1, [
        ['start', 0], ['claim', 0], ['approve ∥ deny', 0],
        ['start', 1], ['claim', 1], ['deny ∥ approve', 1],
        ['start', 2], ['claim', 2], ['replay', 2],
      ]],
      [1, [
        ['start', 0], ['claim', 0], ['deny', 0], ['approve', 0], ['poll', 0],
        ['start', 1], ['claim', 1], ['expiry race', 1], ['approve', 1],
        ['start', 2], ['claim', 2], ['replay', 2], ['poll', 2],
        ['request', 0], ['request', 1], ['race', 0], ['replay', 0], ['replay', 1], ['poll', 0], ['poll', 1],
      ]],
      [HOST_CAP - 1, [
        ['start', 0], ['claim', 0], ['flip deny', 0], ['poll', 0], ['deny', 0],
        ['start', 1], ['claim', 1], ['start', 2], ['claim', 2], ['race', 1], ['poll', 1], ['poll', 2],
      ]],
    ],
  });
}, 15_000);
