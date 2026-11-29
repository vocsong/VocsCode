/**
 * Failure injection for persistence tests: the next whole-file write runs out of disk space the
 * way a real one does. A raw `fs.writeFile` opens its target with flag `w`, so the target is
 * already truncated when the bytes fail to land; an atomic write fails on its temp file instead
 * and leaves the target alone. Both layers are patched, so a test written against this helper
 * passes for an atomic writer and fails for a truncate-in-place one.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { vi } from 'vitest';

function diskFull(): NodeJS.ErrnoException {
  return Object.assign(new Error('injected disk full'), { code: 'ENOSPC' });
}

/** Fails the next `times` whole-file writes (default 1). Returns a restore function; `vi.restoreAllMocks()` also undoes it. */
export async function injectDiskFull(times = 1): Promise<() => void> {
  // FileHandle is not exported; borrow its prototype from a throwaway handle.
  const probe = path.join(os.tmpdir(), `vocs-disk-full-probe-${process.pid}-${Date.now()}`);
  const handle = await fs.open(probe, 'w');
  const proto = Object.getPrototypeOf(handle) as { writeFile: (...args: unknown[]) => Promise<void> };
  await handle.close();
  await fs.rm(probe, { force: true });

  let left = times;
  const originalWriteFile = fs.writeFile.bind(fs);
  const originalHandleWrite = proto.writeFile;
  const raw = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
    if (left <= 0) return originalWriteFile(file, data, options);
    left--;
    await originalWriteFile(file, ''); // flag `w` already truncated the target
    throw diskFull();
  });
  const viaHandle = vi.spyOn(proto, 'writeFile').mockImplementation(async function (this: unknown, ...args: unknown[]) {
    if (left <= 0) return originalHandleWrite.apply(this, args);
    left--;
    throw diskFull();
  });
  return () => {
    raw.mockRestore();
    viaHandle.mockRestore();
  };
}
