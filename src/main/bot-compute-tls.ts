import { createPublicKey, createPrivateKey, generateKeyPairSync, sign, X509Certificate, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import type { Duplex } from 'node:stream';
import { connect, createSecureContext, TLSSocket } from 'node:tls';
import { machineKey } from '../shared/bot-compute';
import { identity } from './bot-compute';
import type { SecretStore } from './secrets';

/** Integration registers this ID in SecretStore.keychainOnly and provisions once at startup. */
export const computeKeyId = 'bot-compute-ed25519';
export async function computeKey(store: Pick<SecretStore, 'secureStorageAvailable' | 'get' | 'has' | 'set'>) {
  if (!store.secureStorageAvailable) throw new Error('Compute requires secure storage');
  const pem = await store.get(computeKeyId);
  if (pem) {
    const key = createPrivateKey(pem);
    machineKey.parse(identity(key));
    return key;
  }
  if (store.has(computeKeyId) || !store.secureStorageAvailable) throw new Error('Compute key unavailable');
  const { privateKey } = generateKeyPairSync('ed25519');
  await store.set(computeKeyId, privateKey.export({ format: 'pem', type: 'pkcs8' }).toString());
  return privateKey;
}

// Electron's BoringSSL needs a P-256 TLS leaf. Issue one per connection under the
// pinned Ed25519 identity. Fixed X.509 v1 fields; no CA or DNS trust involved.
function certificate(key: KeyObject, leaf: KeyObject) {
  const algorithm = '300506032b6570'; // id-Ed25519
  const cn = Buffer.from(machineKey.parse(identity(key))).toString('hex');
  const name = `30473145304306035504030c3c${cn}`;
  const validity = '301e170d3230303130313030303030305a170d3439313233313233353935395a';
  const spki = leaf.export({ type: 'spki', format: 'der' });
  const body = Buffer.concat([Buffer.from(`30820117020101${algorithm}${name}${validity}${name}`, 'hex'), spki]);
  const der = Buffer.concat([Buffer.from('30820165', 'hex'), body, Buffer.from(`${algorithm}034100`, 'hex'), sign(null, body, key)]);
  return new X509Certificate(der).toString();
}

export function channel(stream: Duplex, key: KeyObject, server: boolean) {
  const leaf = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const secureContext = createSecureContext({ minVersion: 'TLSv1.3', cert: certificate(key, leaf.publicKey),
    key: leaf.privateKey.export({ format: 'pem', type: 'pkcs8' }) });
  const socket = server
    ? new TLSSocket(stream, { secureContext, isServer: true, requestCert: true, rejectUnauthorized: false })
    : connect({ socket: stream, secureContext, rejectUnauthorized: false });
  const abort = new AbortController();
  const close = () => { abort.abort(); socket.destroy(); stream.destroy(); };
  stream.once('error', close);
  socket.once('error', close);
  socket.once('close', close);
  const timer = setTimeout(close, 15_000);
  const signal = abort.signal;
  const ready = async () => {
    await once(socket, server ? 'secure' : 'secureConnect', { signal });
    clearTimeout(timer);
    if (socket.isSessionReused()) throw new Error('Fresh compute handshake required');
    const cert = socket.getPeerX509Certificate();
    const issuer = machineKey.parse(cert?.toLegacyObject().subject.CN);
    const publicKey = createPublicKey({ key: Buffer.from(issuer, 'base64'), type: 'spki', format: 'der' });
    if (!cert?.verify(publicKey)) throw new Error('Unverified compute certificate');
    return issuer;
  };
  const limit = 512 * 1024;
  async function* frames() {
    let pending = Buffer.alloc(0);
    for await (const chunk of socket) {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 4) {
        const size = pending.readUInt32BE();
        if (!size || size > limit) throw new Error('Invalid compute frame');
        if (pending.length < size + 4) break;
        const frame: unknown = JSON.parse(pending.toString('utf8', 4, size + 4));
        pending = pending.subarray(size + 4);
        yield frame;
      }
    }
    throw new Error('Incomplete compute exchange');
  }
  const reader = frames();
  return { ready, signal, close: () => { clearTimeout(timer); close(); },
    read: async () => (await reader.next()).value,
    async send(value: unknown) {
      const bytes = Buffer.from(JSON.stringify(value));
      if (bytes.length > limit || signal.aborted) throw new Error('Compute frame unavailable');
      const header = Buffer.alloc(4);
      header.writeUInt32BE(bytes.length);
      await new Promise<void>((resolve, reject) => socket.write(Buffer.concat([header, bytes]), err => err ? reject(err) : resolve()));
    },
  };
}
