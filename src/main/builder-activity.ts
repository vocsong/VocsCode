/** Attribute playbook Builder records using the process tracker’s OS snapshot source. */
import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { OngoingItem } from '../shared/ongoing';
import { git, readCapped } from './git/exec';

interface BuilderLead {
  id: string;
  cwd: string;
  archived?: boolean;
}

interface StatusFile {
  run: string;
  id: string;
  mtimeMs: number;
  size: number;
  read(): Promise<string | undefined>;
}

interface LinuxClock {
  bootId: string;
  bootSeconds: bigint;
  ticksPerSecond: bigint;
}

interface ReaderOptions {
  resolveCheckout(cwd: string): Promise<string | undefined>;
  readStatusFiles(checkout: string): Promise<StatusFile[]>;
  now(): number;
  platform: NodeJS.Platform;
  linuxClock?(): Promise<LinuxClock | undefined>;
}

const PLAYBOOK_ID = /^[a-z0-9][a-z0-9._-]*$/i;
const MAX_STATUS_BYTES = 128 * 1024;
const CHECKOUT_TTL_MS = 10 * 60_000;
const LINUX_START_TOKEN = /^linux:([\da-f-]+):(\d{1,20})$/i;
const UNIX_EPOCH_DATETIME_TICKS = 621355968000000000n;
const exec = promisify(execFile);

async function readLinuxClock(): Promise<LinuxClock | undefined> {
  try {
    const [bootId, procStat, { stdout }] = await Promise.all([
      readFile('/proc/sys/kernel/random/boot_id', 'utf8'), readFile('/proc/stat', 'utf8'),
      exec('getconf', ['CLK_TCK'], { timeout: 1000 })
    ]);
    const boot = /^btime (\d+)$/m.exec(procStat)?.[1];
    const hz = stdout.trim();
    if (boot && /^[1-9]\d*$/.test(hz)) return { bootId: bootId.trim(), bootSeconds: BigInt(boot), ticksPerSecond: BigInt(hz) };
  } catch {
    return undefined; // No trustworthy conversion from boot-relative process ticks.
  }
  return undefined;
}

export async function resolveBuilderCheckout(cwd: string): Promise<string | undefined> {
  const result = await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'], 2_000);
  const common = result.stdout.trimEnd();
  return result.code === 0 && path.isAbsolute(common) ? path.dirname(common) : undefined;
}

async function entries(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export async function readBuilderStatusFiles(checkout: string): Promise<StatusFile[]> {
  const root = path.join(checkout, '.vocs-code', 'playbooks', 'builders');
  const files: StatusFile[] = [];
  for (const run of await entries(root)) {
    if (!run.isDirectory() || !PLAYBOOK_ID.test(run.name)) continue;
    const dir = path.join(root, run.name);
    for (const file of await entries(dir)) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue;
      const id = path.basename(file.name, '.json');
      if (!PLAYBOOK_ID.test(id)) continue;
      const filename = path.join(dir, file.name);
      const info = await stat(filename).catch((error: NodeJS.ErrnoException) => {
        // A concurrent archive can remove the file; inaccessible records are skipped as well.
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'EACCES' || error.code === 'EPERM') return undefined;
        throw error;
      });
      if (info?.isFile() && info.size <= MAX_STATUS_BYTES) {
        files.push({ run: run.name, id, mtimeMs: info.mtimeMs, size: info.size, read: () => readCapped(filename, MAX_STATUS_BYTES) });
      }
    }
  }
  return files;
}

function parse(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function sameProcessStart(record: Record<string, unknown>, startedAt: number, platform: NodeJS.Platform, linuxClock: LinuxClock | undefined): boolean {
  const { processStartTime: token, processStartedAt: epoch } = record;
  if ('processStartedAt' in record) {
    if (typeof epoch !== 'number' || !Number.isFinite(epoch)) return false;
    if (platform === 'linux' && (!linuxClock || typeof token !== 'string' || LINUX_START_TOKEN.exec(token)?.[1] !== linuxClock.bootId)) return false;
    // The epoch is independent of the supervisor's TZ. Keep the snapshot's precision.
    return platform === 'win32' ? Math.abs(epoch - startedAt) <= 1 : Math.floor(epoch / 1000) === Math.floor(startedAt / 1000);
  }
  if (typeof token !== 'string') return false;
  if (platform === 'win32') {
    // CIM UTC DateTime ticks have a year-1 epoch. Both readers truncate to milliseconds;
    // allow at most 1 ms for the WMI/native time precision difference, not launch delay.
    const ticks = /^windows:(\d{1,19})$/.exec(token)?.[1];
    return !!ticks && Math.abs(Number((BigInt(ticks) - UNIX_EPOCH_DATETIME_TICKS) / 10_000n) - startedAt) <= 1;
  }
  // The tracker's ps lstart has whole-second precision. Compare the same second, never an
  // adjacent second. On Linux ps derives it from btime plus whole seconds since boot.
  if (platform === 'linux') {
    const match = LINUX_START_TOKEN.exec(token);
    return !!match && !!linuxClock && match[1] === linuxClock.bootId && linuxClock.ticksPerSecond > 0n &&
      Number(linuxClock.bootSeconds + BigInt(match[2] ?? '0') / linuxClock.ticksPerSecond) === Math.floor(startedAt / 1000);
  }
  const start = /^posix:(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})$/.exec(token)?.[1];
  return !!start && Date.parse(start) === Math.floor(startedAt / 1000) * 1000;
}

function liveItem(file: StatusFile, record: Record<string, unknown>, snapshot: ReadonlyMap<number, number>, now: number,
  platform: NodeJS.Platform, linuxClock: LinuxClock | undefined): OngoingItem | undefined {
  const { id, pid, slice, branch, status } = record;
  if (id !== file.id || (status !== 'running' && status !== 'stalled') ||
      typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 ||
      typeof slice !== 'string' || !slice.trim() || typeof branch !== 'string' || !branch.trim() ||
      typeof record.startedAt !== 'string') return undefined;
  const startedAt = Date.parse(record.startedAt);
  const processStart = snapshot.get(pid);
  if (!Number.isFinite(startedAt) || startedAt > now || processStart === undefined || !Number.isSafeInteger(processStart) ||
      processStart <= 0 || processStart > now || !sameProcessStart(record, processStart, platform, linuxClock)) return undefined;
  if (record.endedAt !== null && record.endedAt !== undefined) {
    const endedAt = typeof record.endedAt === 'string' ? Date.parse(record.endedAt) : NaN;
    if (!Number.isFinite(endedAt) || endedAt < startedAt || processStart > endedAt) return undefined;
  }
  // Only Builder display metadata crosses to paired web shells, not the PID, worktree or launch data.
  return { id: `builder:${file.run}/${id}`, kind: 'builder', label: `${slice} · ${branch}`, detail: status, startedAt };
}

interface CachedRecord {
  mtimeMs: number;
  size: number;
  record: Record<string, unknown> | undefined;
}

/** Cache checkout resolution and disk contents, not liveness or attribution. */
export function createBuilderActivityReader({ resolveCheckout, readStatusFiles, now, platform, linuxClock = readLinuxClock }: ReaderOptions) {
  const checkouts = new Map<string, { requestedAt: number; root: Promise<string | undefined> }>();
  const records = new Map<string, Map<string, CachedRecord>>();
  const cwdKey = (cwd: string) => platform === 'win32' ? path.win32.normalize(cwd).replace(/\\+$/, '').toLowerCase() : cwd;
  let linux: Promise<LinuxClock | undefined> | undefined;
  return async (sessions: readonly BuilderLead[], snapshot: ReadonlyMap<number, number>, onlyCwd?: string): Promise<Map<string, OngoingItem[]>> => {
    const sampledAt = now();
    const leads = new Set<string>();
    const cwdLeads = new Map<string, string | null>();
    const cwdPaths = new Map<string, string>();
    for (const session of sessions) {
      if (session.archived) continue;
      const key = cwdKey(session.cwd);
      leads.add(session.id);
      cwdLeads.set(key, cwdLeads.has(key) ? null : session.id);
      if (onlyCwd === undefined || key === cwdKey(onlyCwd)) cwdPaths.set(key, session.cwd);
    }
    for (const key of checkouts.keys()) if (!cwdLeads.has(key)) checkouts.delete(key);
    const roots = new Map<string, string>();
    for (const [key, cwd] of cwdPaths) {
      let checkout = checkouts.get(key);
      if (!checkout || sampledAt - checkout.requestedAt >= CHECKOUT_TTL_MS) {
        const root = resolveCheckout(cwd).catch((error) => {
          if (checkouts.get(key)?.root === root) checkouts.delete(key);
          throw error;
        });
        checkout = { requestedAt: sampledAt, root };
        checkouts.set(key, checkout);
      }
      const root = await checkout.root;
      if (root) roots.set(cwdKey(root), root);
    }
    if (onlyCwd === undefined) for (const key of records.keys()) if (!roots.has(key)) records.delete(key);
    const result = new Map<string, OngoingItem[]>();
    for (const [key, root] of roots) {
      const previous = records.get(key);
      const latest = new Map<string, CachedRecord>();
      for (const file of await readStatusFiles(root)) {
        const fileKey = `${file.run}/${file.id}`;
        let cached = previous?.get(fileKey);
        if (cached?.mtimeMs !== file.mtimeMs || cached.size !== file.size) {
          const text = await file.read();
          if (text === undefined) continue; // Retry transient read failures on the next sample.
          const parsed = parse(text);
          // Keep only the fingerprint of terminal records, which cannot produce an item.
          const terminal = parsed?.status === 'done' || parsed?.status === 'failed' || parsed?.status === 'stopped';
          cached = { mtimeMs: file.mtimeMs, size: file.size, record: terminal ? undefined : parsed };
        }
        latest.set(fileKey, cached);
        const record = cached.record;
        if (!record) continue;
        const lead = 'leadSession' in record
          ? typeof record.leadSession === 'string' && leads.has(record.leadSession) ? record.leadSession : undefined
          : typeof record.leadCwd === 'string' ? cwdLeads.get(cwdKey(record.leadCwd)) : undefined;
        if (!lead) continue;
        const clock = platform === 'linux' ? await (linux ??= linuxClock()) : undefined;
        if (platform === 'linux' && !clock) linux = undefined; // Retry a failed OS clock read later.
        const item = liveItem(file, record, snapshot, sampledAt, platform, clock);
        if (!item) continue;
        const items = result.get(lead);
        if (items) items.push(item);
        else result.set(lead, [item]);
      }
      records.set(key, latest);
    }
    for (const items of result.values()) items.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    return result;
  };
}
