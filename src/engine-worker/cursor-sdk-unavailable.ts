// Build-time stand-in for @cursor/sdk in the engine worker bundle (scripts/build-engine-worker.mjs).
// The worker serves Pi only; desktop modules in its import graph load the Cursor SDK lazily, and any
// such use must fail clearly instead of shipping the SDK.
function unavailable(): never {
  throw new Error('Cursor is not available in the Vocs Engine worker.');
}

export const Cursor = new Proxy({}, { get: unavailable });

export class FileCredentialStore {
  constructor() {
    unavailable();
  }
}
