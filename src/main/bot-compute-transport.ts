import { z } from 'zod';
import { pairing } from '../shared/bot-compute';
import type { ComputeWire } from '../shared/bot-compute-wire';
import { identity, pairingFingerprint, verifyConfirmation } from './bot-compute';
import { computeKey, serveCompute } from './bot-compute-direct';
import type { ComparePair, ComputeClient, ComputeDial, ComputeEndpoint } from './bot-compute-direct-ports';
import { directFirst, relayStream } from './bot-compute-relay';

export const computePinsId = 'bot-compute-pins-v1';
const records = z.array(z.strictObject({ pair: pairing, proof: z.string().length(88) })).max(128);

/** One controller per profile. Poison this instance after a failed vault write: an in-memory
 * SecretStore value alone is not evidence of a durable pin. */
export async function computeController(vault: Parameters<typeof computeKey>[0]) {
  const key = await computeKey(vault);
  const peer = identity(key);
  const raw = await vault.get(computePinsId);
  if (raw === undefined && vault.has(computePinsId)) throw new Error('Compute pins unavailable');
  let pins = records.parse(raw === undefined ? [] : JSON.parse(raw));
  function validate(next: typeof pins) {
    const seen = new Set<string>();
    for (const { pair, proof } of records.parse(next)) {
      if (pair.peer !== peer || seen.has(pair.host)) throw new Error('Invalid compute pin');
      verifyConfirmation(pair, pair.host, proof);
      seen.add(pair.host);
    }
  }
  validate(pins);
  let healthy = true;
  let generation = 0;
  let tail = Promise.resolve();
  function update(change: () => typeof pins) {
    const result = tail.then(async () => {
      if (!healthy || !vault.secureStorageAvailable) throw new Error('Compute vault unavailable');
      const next = change();
      validate(next);
      try {
        await vault.set(computePinsId, JSON.stringify(next));
        if (!vault.secureStorageAvailable) throw new Error('Compute vault unavailable');
        pins = next;
      } catch (error) { healthy = false; throw error; }
    });
    tail = result.catch(() => { healthy = false; });
    return result;
  }
  async function paired(host: string) {
    await tail;
    return healthy && vault.secureStorageAvailable && pins.some(pin => pin.pair.host === host);
  }
  function client(direct: ComputeDial, enabled: () => boolean, relay: () => Promise<ComputeWire>, compare: ComparePair): ComputeClient {
    const epoch = generation;
    return {
      key, compare, dial: directFirst(direct, enabled, async () => relayStream(optedWire(await relay(), enabled))),
      paired: async host => await paired(host) && epoch === generation,
      save: (pair, proof) => update(() => {
        if (epoch !== generation) throw new Error('Pairing cancelled');
        return [...pins.filter(pin => pin.pair.host !== pair.host), { pair: pairing.parse(pair), proof }];
      }),
    };
  }
  return { key, client, paired, unpair(host: string) {
    generation++;
    return update(() => pins.filter(pin => pin.pair.host !== host));
  } };
}

/** A local window is single-use and never restored after restart. Reopening invalidates
 * outstanding comparisons, even if the same controller immediately reconnects. */
export function pairingHost(host: Omit<ComputeEndpoint, 'pairingOpen'>, now = Date.now) {
  let expiresAt = 0;
  let generation = 0;
  let pending: string | undefined;
  const close = () => { generation++; expiresAt = 0; pending = undefined; };
  const pairingOpen = () => {
    const remaining = expiresAt - now();
    if (expiresAt && (!host.enabled() || remaining <= 0 || remaining > 300_000)) close();
    return expiresAt !== 0;
  };
  const endpoint: ComputeEndpoint = {
    ...host, pairingOpen,
    async begin(peer, nonce) {
      if (!pairingOpen()) throw new Error('Pairing closed');
      const epoch = generation;
      const pair = await host.begin(peer, nonce);
      if (!pairingOpen() || epoch !== generation) throw new Error('Pairing expired');
      pending = pairingFingerprint(pair);
      return pair;
    },
    async accept(pair, proof, compared) {
      if (!pairingOpen() || pending !== pairingFingerprint(pair) || pending !== compared) throw new Error('Pairing expired');
      close();
      return host.accept(pair, proof, compared);
    },
  };
  return { endpoint, close, get expiresAt() { return pairingOpen() ? expiresAt : 0; }, open() {
    close();
    if (!host.enabled()) throw new Error('Hosting disabled');
    expiresAt = now() + 300_000;
  } };
}

// A local opt-out takes effect even before the relay observes the registration closing.
function optedWire(wire: ComputeWire, enabled: () => boolean): ComputeWire {
  return {
    get bufferedAmount() { return wire.bufferedAmount; },
    send(bytes) {
      if (!enabled()) { wire.close(); throw new Error('Relay disabled'); }
      wire.send(bytes);
    },
    listen(receive, closed) {
      wire.listen(data => {
        if (enabled()) receive(data);
        else { wire.close(); closed(); }
      }, closed);
    },
    close: () => wire.close(),
  };
}

export async function serveRelay(wire: ComputeWire, endpoint: ComputeEndpoint, enabled: () => boolean) {
  if (!enabled()) { wire.close(); return; }
  await serveCompute(relayStream(optedWire(wire, enabled)), { ...endpoint, enabled: () => enabled() && endpoint.enabled() });
}
