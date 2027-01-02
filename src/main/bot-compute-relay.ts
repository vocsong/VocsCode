import { Duplex } from 'node:stream';
import { binaryFrame, bufferLimit, frameLimit, sendFrame, type ComputeWire } from '../shared/bot-compute-wire';

/** Raw carrier for Direct's end-to-end channel only. Never pass job messages here. */
export function relayStream(socket: ComputeWire): Duplex {
  const stream = new Duplex({
    highWaterMark: bufferLimit,
    read() {},
    write(chunk: Buffer, _encoding, done) {
      try {
        if (chunk.length > bufferLimit) throw new Error('Compute write too large');
        for (let i = 0; i < chunk.length; i += frameLimit) {
          sendFrame(socket, chunk.subarray(i, i + frameLimit));
        }
      } catch {
        done(new Error('Compute transport unavailable'));
        return;
      }
      done();
    },
    final(done) {
      this.destroy();
      done();
    },
    destroy(error, done) {
      try { socket.close(); } finally { done(error); }
    },
  });
  try {
    socket.listen(data => {
      if (stream.destroyed) return;
      const frame = binaryFrame(data);
      if (!frame || stream.readableLength + frame.length > bufferLimit) stream.destroy();
      else stream.push(Buffer.from(frame));
    }, () => stream.destroy());
  } catch {
    stream.destroy();
    throw new Error('Compute transport unavailable');
  }
  return stream;
}

/** Dial only: null exclusively means LAN/VPN connectivity exhausted before handshake.
 * No catch-and-redial, race, migration or replay. Both paths use the caller's same
 * pinned peer and grant context. Runner owns retry after uncertain delivery. */
export async function connectCompute<T>(
  dialDirect: () => Promise<Duplex | null>,
  relayEnabled: () => boolean,
  dialRelay: () => Promise<Duplex>,
  authenticate: (carrier: Duplex) => Promise<T>,
): Promise<T> {
  const direct = await dialDirect();
  if (direct === null && relayEnabled() !== true) throw new Error('Compute peer unreachable');
  const carrier = direct ?? await dialRelay();
  try {
    if (direct === null && relayEnabled() !== true) throw new Error('Compute relay disabled');
    return await authenticate(carrier);
  } catch (error) {
    carrier.destroy();
    throw error;
  }
}
