/** Filesystem helpers shared by the main process: JSON and JSONL persistence. Path containment lives in `./paths`. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Logger } from '../log';

export interface ReadOptions {
  /** Where to report a quarantined or unreadable file; a store silently falling back to empty is a support nightmare. */
  log?: Logger;
}

export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

export async function readJson<T>(file: string, fallback: T, options: ReadOptions = {}): Promise<T> {
  try {
    const raw = await fs.readFile(file, 'utf8');
    return JSON.parse(raw) as T;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return fallback;
    const reason = e instanceof Error ? e.message : String(e);
    if (code) {
      // Not corruption but an unreadable file (permissions, a lock): there is nothing to quarantine.
      options.log?.('warn', `could not read ${file} (${code}); using defaults: ${reason}`);
      return fallback;
    }
    // Corrupt JSON: keep a backup and return fallback rather than crashing the app.
    const backup = `${file}.corrupt-${Date.now()}`;
    try {
      await fs.copyFile(file, backup);
      options.log?.('warn', `${file} is not valid JSON (${reason}); moved a copy to ${backup} and using defaults`);
    } catch (copyError) {
      options.log?.('warn', `${file} is not valid JSON (${reason}) and could not be backed up (${copyError instanceof Error ? copyError.message : String(copyError)}); using defaults`);
    }
    return fallback;
  }
}

let tmpCounter = 0;

/** Windows reports these while another handle still has the target open, and they clear on their own. */
const TRANSIENT_RENAME_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (attempt >= 5 || !TRANSIENT_RENAME_ERRORS.has(code)) throw e;
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
    }
  }
}

/**
 * JSON its owner serialized already, as `JSON.stringify(data, null, 2)`, for `writeJson`. The text is
 * fixed the moment it is made, so a caller whose data keeps changing while the write waits its turn
 * needs no deep copy to freeze it, and the file gets exactly the bytes `writeJson(file, data)` would
 * have written at that moment.
 */
export class SerializedJson {
  constructor(readonly text: string) {}
}

/** `JSON.stringify(data, null, 2)` now, for `writeJson` to write later. */
export function serializeJson(data: unknown): SerializedJson {
  return new SerializedJson(JSON.stringify(data, null, 2));
}

async function writeJsonOnce(file: string, data: unknown, mode?: number): Promise<void> {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${(tmpCounter = (tmpCounter + 1) % 1_000_000)}.tmp`;
  try {
    const handle = await fs.open(tmp, 'w');
    try {
      // Secret stores pass 0600 so the restrictive mode is present before the atomic rename.
      if (mode !== undefined) await handle.chmod(mode);
      await handle.writeFile(data instanceof SerializedJson ? data.text : JSON.stringify(data, null, 2), 'utf8');
      // Flush to disk before the rename: without the fsync an unclean shutdown can leave the
      // renamed target zero-filled (size intact, data still in cache), wiping the store.
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

/** In-flight write per file, so two callers never rename onto the same target at once. */
const writeChain = new Map<string, Promise<void>>();

/**
 * Atomic JSON write: write to a unique temp file, then rename over the target. Writes to the same
 * path are serialized rather than racing, because on Windows two concurrent renames onto one target
 * make the loser fail with EPERM. The rename is also retried for transient locks (antivirus, indexer).
 */
export async function writeJson(file: string, data: unknown, options: { mode?: number } = {}): Promise<void> {
  const run = (writeChain.get(file) ?? Promise.resolve()).then(
    () => writeJsonOnce(file, data, options.mode),
    () => writeJsonOnce(file, data, options.mode)
  );
  writeChain.set(file, run);
  try {
    await run;
  } finally {
    if (writeChain.get(file) === run) writeChain.delete(file);
  }
}

/** Atomic write of a text file (JSONL logs), serialized per path like `writeJson`. */
export async function writeText(file: string, text: string): Promise<void> {
  const run = (writeChain.get(file) ?? Promise.resolve()).then(
    () => writeTextOnce(file, text),
    () => writeTextOnce(file, text)
  );
  writeChain.set(file, run);
  try {
    await run;
  } finally {
    if (writeChain.get(file) === run) writeChain.delete(file);
  }
}

/** Queue behind any in-flight atomic write so its rename cannot recreate a cleared file. */
export async function removeWrittenFile(file: string): Promise<void> {
  const remove = () => fs.rm(file, { force: true });
  const run = (writeChain.get(file) ?? Promise.resolve()).then(remove, remove);
  writeChain.set(file, run);
  try {
    await run;
  } finally {
    if (writeChain.get(file) === run) writeChain.delete(file);
  }
}

async function writeTextOnce(file: string, text: string): Promise<void> {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.${(tmpCounter = (tmpCounter + 1) % 1_000_000)}.tmp`;
  // The rename replaces the file, so carry its permissions over: a user who restricted a config
  // that holds tokens (`.mcp.json`) must not find it world-readable after a save.
  const previousMode = await fs.stat(file).then((s) => s.mode & 0o7777, () => undefined);
  try {
    const handle = await fs.open(tmp, 'w');
    try {
      if (previousMode !== undefined && process.platform !== 'win32') await handle.chmod(previousMode);
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameWithRetry(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

export async function appendLine(file: string, line: string): Promise<void> {
  await ensureDir(path.dirname(file));
  await fs.appendFile(file, line + '\n', 'utf8');
}

export async function readJsonl<T>(file: string, options: ReadOptions = {}, prefix?: { bytes: number; onRow: (row: T) => void }): Promise<T[]> {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const out: T[] = [];
    let skipped = 0;
    let remaining = prefix?.bytes ?? 0;
    const lines = raw.split('\n');
    for (const [index, line] of lines.entries()) {
      const inPrefix = remaining > 0;
      if (inPrefix) remaining -= Buffer.byteLength(line) + (index < lines.length - 1 ? 1 : 0);
      const t = line.trim();
      if (!t) continue;
      try {
        const row = JSON.parse(t) as T;
        out.push(row);
        if (inPrefix && remaining >= 0) prefix?.onRow(row);
      } catch {
        skipped++; // a torn last line after a crash is expected; anything more is worth a look
      }
    }
    if (skipped) options.log?.('warn', `${file}: skipped ${skipped} unparsable line(s) out of ${out.length + skipped}`);
    return out;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') options.log?.('warn', `could not read ${file}: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function rmrf(p: string): Promise<void> {
  await fs.rm(p, { recursive: true, force: true });
}
