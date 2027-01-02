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

type Dial = () => Promise<Duplex>;
const unreachable = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT']);

/** Supply as Direct's ComputeClient.dial. Only raw connection attempts belong here:
 * authentication, pairing and job delivery happen AFTER this returns, never in the retry scope. */
export function directFirst(dialDirect: Dial, relayEnabled: () => boolean, dialRelay: Dial): Dial {
  return async () => {
    try {
      return await dialDirect();
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string' ||
          !unreachable.has(error.code) || relayEnabled() !== true) throw error;
    }
    const carrier = await dialRelay();
    try {
      if (relayEnabled() !== true) throw new Error('Compute relay disabled');
      return carrier;
    } catch (error) {
      carrier.destroy();
      throw error;
    }
  };
}
