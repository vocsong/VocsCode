// One dedicated, ordered binary connection per channel. No multiplexing or routing headers.
export interface ComputeWire {
  readonly bufferedAmount: number;
  send(bytes: Uint8Array): void;
  /** Idempotent; releases listeners. */
  close(): void;
  /** Deliver errors, expiry, revocation and disconnects through closed. */
  listen(receive: (data: unknown) => void, closed: () => void): void;
}

export const frameLimit = 64 * 1024;
export const bufferLimit = 8 * frameLimit;

export function binaryFrame(data: unknown): Uint8Array | undefined {
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  if (bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= frameLimit) return bytes;
  return undefined;
}

export function sendFrame(wire: ComputeWire, bytes: Uint8Array) {
  const queued = wire.bufferedAmount;
  if (!Number.isSafeInteger(queued) || queued < 0 || queued + bytes.byteLength > bufferLimit) {
    throw new Error('Compute transport overloaded');
  }
  wire.send(Uint8Array.from(bytes));
}
