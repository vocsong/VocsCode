/** Attribute playbook Builder records using the process tracker’s existing OS sample. */
import { readdir } from 'node:fs/promises';
import path from 'node:path';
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
  text: string;
}

interface ReaderOptions {
  resolveCheckout(cwd: string): Promise<string | undefined>;
  readStatusFiles(checkout: string): Promise<StatusFile[]>;
  now(): number;
  platform: NodeJS.Platform;
}

// Allow up to two minutes for the supervisor launch and coarse OS process timestamps.
const START_TOLERANCE_MS = 120_000;
const PLAYBOOK_ID = /^[a-z0-9][a-z0-9._-]*$/i;
const MAX_STATUS_BYTES = 128 * 1024;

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
      const text = await readCapped(path.join(dir, file.name), MAX_STATUS_BYTES);
      if (text !== undefined) files.push({ run: run.name, id, text });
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

function liveItem(file: StatusFile, record: Record<string, unknown>, snapshot: ReadonlyMap<number, number>, now: number): OngoingItem | undefined {
  const { id, pid, slice, branch, status } = record;
  if (id !== file.id || (status !== 'running' && status !== 'stalled') ||
      typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0 ||
      typeof slice !== 'string' || !slice.trim() || typeof branch !== 'string' || !branch.trim() ||
      typeof record.startedAt !== 'string') return undefined;
  const startedAt = Date.parse(record.startedAt);
  const processStart = snapshot.get(pid);
  if (!Number.isFinite(startedAt) || startedAt > now || processStart === undefined || !Number.isFinite(processStart) ||
      processStart <= 0 || processStart > now || Math.abs(processStart - startedAt) > START_TOLERANCE_MS) return undefined;
  if (record.endedAt !== null && record.endedAt !== undefined) {
    const endedAt = typeof record.endedAt === 'string' ? Date.parse(record.endedAt) : NaN;
    if (!Number.isFinite(endedAt) || endedAt < startedAt || processStart > endedAt) return undefined;
  }
  // Only Builder display metadata crosses to paired web shells, not the PID, worktree or launch data.
  return { id: `builder:${file.run}/${id}`, kind: 'builder', label: `${slice} · ${branch}`, detail: status, startedAt };
}

/** Dependencies are injected; only the cwd → main checkout lookup is cached across samples. */
export function createBuilderActivityReader({ resolveCheckout, readStatusFiles, now, platform }: ReaderOptions) {
  const checkouts = new Map<string, string | undefined>();
  const cwdKey = (cwd: string) => platform === 'win32' ? path.win32.normalize(cwd).replace(/\\+$/, '').toLowerCase() : cwd;
  return async (sessions: readonly BuilderLead[], snapshot: ReadonlyMap<number, number>): Promise<Map<string, OngoingItem[]>> => {
    const sampledAt = now();
    const leads = new Set<string>();
    const cwdLeads = new Map<string, string | null>();
    const cwdPaths = new Map<string, string>();
    for (const session of sessions) {
      if (session.archived) continue;
      const key = cwdKey(session.cwd);
      leads.add(session.id);
      cwdLeads.set(key, cwdLeads.has(key) ? null : session.id);
      cwdPaths.set(key, session.cwd);
    }
    const roots = new Map<string, string>();
    for (const [key, cwd] of cwdPaths) {
      if (!checkouts.has(key)) checkouts.set(key, await resolveCheckout(cwd));
      const root = checkouts.get(key);
      if (root) roots.set(cwdKey(root), root);
    }
    const result = new Map<string, OngoingItem[]>();
    for (const root of roots.values()) {
      for (const file of await readStatusFiles(root)) {
        const record = parse(file.text);
        if (!record) continue;
        const lead = typeof record.leadSession === 'string' && leads.has(record.leadSession) ? record.leadSession
          : typeof record.leadCwd === 'string' ? cwdLeads.get(cwdKey(record.leadCwd)) : undefined;
        if (!lead) continue;
        const item = liveItem(file, record, snapshot, sampledAt);
        if (!item) continue;
        const items = result.get(lead);
        if (items) items.push(item);
        else result.set(lead, [item]);
      }
    }
    for (const items of result.values()) items.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    return result;
  };
}
