/**
 * Keeps the bundled v* playbook skills in each harness's global skills folder
 * (docs/specs/2026-11-29-vocs-playbooks.md, decisions 7, 8 and 34). No Electron imports.
 *
 * A manifest inside each skills folder records the file hashes Vocs Code wrote and the pack version.
 * "Untouched" means the files on disk still match those hashes; only untouched copies are ever
 * updated or removed. An edited copy, a same-named folder Vocs Code didn't write, and a copy the
 * user deleted are all left exactly as they are.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { SKILL_PACK_MANIFEST, type SkillPackHarnessStatus, type SkillPackSkillState, type SkillPackStatus } from '../shared/skill-pack';
import type { AppSettings, SkillHarness } from '../shared/types';
import type { Logger } from './log';
import { BUNDLED_SKILL_PACK, SKILL_PACK_VERSION, fileHash, type SkillPackBundle } from './skill-pack-bundle';
import { skillRoots } from './skills';
import { errorMessage } from './util/async';
import { ensureDir, readJson, rmrf, writeJson } from './util/fs';

const PACK_ID = 'vocs-playbooks';

type Hashes = Record<string, string>;
/**
 * Per skill: the hashes and pack version of Vocs Code's copy, or a tombstone. `adopted` marks a copy
 * someone put there by hand that matched the pack: it is kept up to date, but switching the harness
 * off or retiring the skill only forgets it — it was never Vocs Code's to delete.
 */
type Entry = { files: Hashes; version: number; adopted?: true } | { removed: true; retired?: number };
interface Manifest {
  pack: string;
  version: number;
  skills: Record<string, Entry>;
}

/** A folder Vocs Code must not treat as its own: a link, or not a plain directory tree. */
const FOREIGN = 'foreign' as const;

/**
 * Whether this run may write to the shared harness folders. An isolated profile
 * (VOCS_CODE_USER_DATA, used by every E2E suite) never does unless VOCS_CODE_SKILL_SYNC=1;
 * VOCS_CODE_SKILL_SYNC=0 switches it off everywhere.
 */
export function skillSyncAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.VOCS_CODE_SKILL_SYNC === '0') return false;
  if (env.VOCS_CODE_USER_DATA && env.VOCS_CODE_SKILL_SYNC !== '1') return false;
  return true;
}

async function readManifest(root: string): Promise<Manifest> {
  const raw = await readJson<Partial<Manifest> | null>(path.join(root, SKILL_PACK_MANIFEST), null);
  const skills: Record<string, Entry> = {};
  const packVersion = typeof raw?.version === 'number' && Number.isFinite(raw.version) ? raw.version : 0;
  if (raw && typeof raw.skills === 'object' && raw.skills) {
    for (const [name, entry] of Object.entries(raw.skills)) {
      if (!entry || typeof entry !== 'object') continue;
      if ((entry as { removed?: unknown }).removed === true) {
        const retired = (entry as { retired?: unknown }).retired;
        skills[name] = typeof retired === 'number' && Number.isFinite(retired) ? { removed: true, retired } : { removed: true };
      }
      else if (typeof (entry as { files?: unknown }).files === 'object' && (entry as { files?: unknown }).files) {
        const v = (entry as { version?: unknown }).version;
        skills[name] = {
          files: { ...(entry as { files: Hashes }).files },
          version: typeof v === 'number' && Number.isFinite(v) ? v : packVersion,
          ...((entry as { adopted?: unknown }).adopted === true ? { adopted: true as const } : {})
        };
      }
    }
  }
  return { pack: PACK_ID, version: packVersion, skills };
}

/** Hashes of every file under a skill folder; null when absent; FOREIGN for links or odd entries. */
async function hashDir(dir: string): Promise<Hashes | null | typeof FOREIGN> {
  let st: import('node:fs').Stats;
  try {
    st = await fs.lstat(dir);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return FOREIGN;
  const out: Hashes = {};
  const walk = async (abs: string, rel: string): Promise<boolean> => {
    for (const e of await fs.readdir(abs, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      const child = path.join(abs, e.name);
      if (e.isSymbolicLink()) return false;
      if (e.isDirectory()) {
        if (!(await walk(child, childRel))) return false;
      } else if (e.isFile()) {
        out[childRel] = fileHash(await fs.readFile(child, 'utf8'));
      } else return false;
    }
    return true;
  };
  return (await walk(dir, '')) ? out : FOREIGN;
}

function sameHashes(a: Hashes, b: Hashes): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] === a[k]);
}

function bundleHashes(files: ReadonlyMap<string, string>): Hashes {
  return Object.fromEntries([...files].map(([rel, text]) => [rel, fileHash(text)]));
}

type Action = 'none' | 'install' | 'update' | 'adopt' | 'tombstone';
interface Plan {
  name: string;
  files: ReadonlyMap<string, string>;
  state: SkillPackSkillState;
  action: Action;
}

async function planRoot(root: string, manifest: Manifest, bundle: SkillPackBundle, version: number): Promise<Plan[]> {
  const plans: Plan[] = [];
  // A copy moved aside mid-swap (this or another instance, or a crash not yet recovered) is not a deletion.
  const inFlight = await movedAside(root);
  for (const [name, files] of bundle) {
    const recorded = manifest.skills[name];
    // A pack that retired this skill blocks older packs from bringing it back; a newer pack that
    // ships it again starts fresh.
    const entry = recorded && 'removed' in recorded && recorded.retired !== undefined && version > recorded.retired ? undefined : recorded;
    const want = bundleHashes(files);
    const cur = await hashDir(path.join(root, name));
    if (cur === null) {
      if (inFlight.has(name)) plans.push({ name, files, state: 'missing', action: 'none' });
      else if (entry && 'files' in entry) plans.push({ name, files, state: 'removed', action: 'tombstone' });
      else if (entry && 'removed' in entry) plans.push({ name, files, state: 'removed', action: 'none' });
      else plans.push({ name, files, state: 'missing', action: 'install' });
    } else if (cur === FOREIGN) {
      plans.push({ name, files, state: 'conflict', action: 'none' });
    } else if (entry && 'files' in entry) {
      // Already exactly this pack's copy (e.g. an update whose manifest write was interrupted): ours.
      if (sameHashes(cur, want)) plans.push({ name, files, state: 'current', action: sameHashes(entry.files, want) && entry.version >= version ? 'none' : 'adopt' });
      else if (!sameHashes(cur, entry.files)) plans.push({ name, files, state: 'modified', action: 'none' });
      // Per skill, so a copy restored to what Vocs Code wrote still gets the update it missed.
      else if (version > entry.version) plans.push({ name, files, state: 'outdated', action: 'update' });
      else plans.push({ name, files, state: 'current', action: 'none' });
    } else if (sameHashes(cur, want)) {
      // An identical copy someone installed by hand (or an earlier manifest that was lost) becomes ours.
      plans.push({ name, files, state: 'current', action: 'adopt' });
    } else {
      plans.push({ name, files, state: 'conflict', action: 'none' });
    }
  }
  return plans;
}

let stageCounter = 0;
/** Exactly the names stagingTag() produces: pid-time-counter. Anything else is not ours. */
const STAGING = /^\.vocs-code-(stage|old)-(v[a-z]+)-\d+-(\d+)-\d+$/;

/** Skills whose copy is moved aside in this folder right now. */
async function movedAside(root: string): Promise<Set<string>> {
  const names = new Set<string>();
  for (const entry of await fs.readdir(root).catch(() => [] as string[])) {
    const [, kind, name] = STAGING.exec(entry) ?? [];
    if (kind === 'old' && name) names.add(name);
  }
  return names;
}

/**
 * Cleans up after an interrupted placeSkill (crash, power loss): a copy moved aside whose
 * replacement never landed goes back in place — otherwise it would look deleted by the user —
 * and leftover staging folders are removed.
 */
/** Staging younger than this may belong to another running instance (dev build next to the installed app). */
const STALE_STAGING_MS = 10 * 60_000;

/** Puts a folder that holds someone's edits under a name Vocs Code never touches again. */
async function keepAside(root: string, dir: string, name: string): Promise<void> {
  await fs.rename(dir, path.join(root, `.vocs-code-kept-${name}-${stagingTag()}`)).catch(() => undefined);
}

/**
 * `known` answers whether a set of hashes is a copy Vocs Code wrote for that skill (its manifest
 * record or the bundled pack). Only such copies are restored or deleted.
 */
async function recoverStaging(root: string, known: (name: string, hashes: Hashes) => boolean, now = Date.now()): Promise<void> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const [, kind, name, stagedAt] = (e.isDirectory() ? STAGING.exec(e.name) : null) ?? [];
    if (!name) continue;
    if (now - Number(stagedAt) < STALE_STAGING_MS) continue;
    const full = path.join(root, e.name);
    if (kind === 'stage') {
      await rmrf(full).catch(() => undefined);
      continue;
    }
    const dest = path.join(root, name);
    const aside = await hashDir(full);
    if (aside === null) continue;
    if (aside === FOREIGN || !known(name, aside)) await keepAside(root, full, name);
    else if ((await hashDir(dest)) === null) await fs.rename(full, dest).catch(() => undefined);
    else await rmrf(full).catch(() => undefined);
  }
}

/** Raised when a folder changed between planning and the move: it is put back and left alone. */
class ChangedOnDisk extends Error {}

function stagingTag(): string {
  return `${process.pid}-${Date.now()}-${(stageCounter = (stageCounter + 1) % 1_000_000)}`;
}

/**
 * Moves an untouched copy out of the way, then re-checks it. The rename is atomic, so an edit saved
 * before it is caught here (the copy goes straight back) and nothing can edit it after: a save that
 * raced planning is never lost.
 */
async function moveAsideIfUntouched(root: string, name: string, expected: Hashes, tag: string): Promise<string> {
  const dest = path.join(root, name);
  const aside = path.join(root, `.vocs-code-old-${name}-${tag}`);
  await fs.rename(dest, aside);
  let now: Awaited<ReturnType<typeof hashDir>>;
  try {
    now = await hashDir(aside);
  } catch (e) {
    await fs.rename(aside, dest).catch(() => undefined);
    throw e;
  }
  if (now === null || now === FOREIGN || !sameHashes(now, expected)) {
    await fs.rename(aside, dest).catch(() => keepAside(root, aside, name));
    throw new ChangedOnDisk(`${name} changed on disk`);
  }
  return aside;
}

/**
 * Puts a complete skill folder in place, or nothing: files are staged in a dot-folder (harnesses
 * skip those) and renamed in. A half-written folder would otherwise no longer match the bundle and
 * be mistaken for the user's own on the next sync. Replacing moves the untouched old copy aside
 * (re-checked, see moveAsideIfUntouched) and restores it if the swap fails.
 */
async function placeSkill(root: string, name: string, files: ReadonlyMap<string, string>, replacing: Hashes | null): Promise<void> {
  const tag = stagingTag();
  const stage = path.join(root, `.vocs-code-stage-${name}-${tag}`);
  const dest = path.join(root, name);
  let aside: string | null = null;
  try {
    for (const [rel, text] of files) {
      const file = path.join(stage, ...rel.split('/'));
      await ensureDir(path.dirname(file));
      await fs.writeFile(file, text, 'utf8');
    }
    const staged = await hashDir(stage);
    if (staged === null || staged === FOREIGN || !sameHashes(staged, bundleHashes(files))) throw new Error(`staging for ${name} is incomplete`);
    if (replacing) aside = await moveAsideIfUntouched(root, name, replacing, tag);
    await fs.rename(stage, dest);
  } catch (e) {
    await rmrf(stage).catch(() => undefined);
    if (aside) await fs.rename(aside, dest).catch(() => undefined);
    throw e;
  }
  if (aside && replacing) await discardAside(root, aside, name, replacing);
}

/** Last check before deleting a moved-aside copy: anything that changed since is kept, not deleted. */
async function discardAside(root: string, aside: string, name: string, expected: Hashes): Promise<void> {
  const now = await hashDir(aside).catch(() => FOREIGN);
  if (now !== null && now !== FOREIGN && sameHashes(now, expected)) await rmrf(aside).catch(() => undefined);
  else if (now !== null) await keepAside(root, aside, name);
}

/** Deletes an untouched copy; an edit that raced planning keeps the folder (see moveAsideIfUntouched). */
async function removeUntouched(root: string, name: string, expected: Hashes): Promise<void> {
  const aside = await moveAsideIfUntouched(root, name, expected, stagingTag());
  await discardAside(root, aside, name, expected);
}

export interface SkillPackOptions {
  settings: { get(): AppSettings; update(patch: Partial<AppSettings>): Promise<AppSettings> };
  log: Logger;
  allowed?: boolean;
  home?: string;
  bundle?: SkillPackBundle;
  version?: number;
}

export class SkillPackService {
  private readonly bundle: SkillPackBundle;
  private readonly version: number;
  private readonly allowed: boolean;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: SkillPackOptions) {
    this.bundle = opts.bundle ?? BUNDLED_SKILL_PACK;
    this.version = opts.version ?? SKILL_PACK_VERSION;
    this.allowed = opts.allowed ?? skillSyncAllowed();
  }

  /** Operations run one at a time, so a status read waits for the startup sync to finish. */
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private disabled(): Set<SkillHarness> {
    return new Set(this.opts.settings.get().skillPack?.disabled ?? []);
  }

  status(): Promise<SkillPackStatus> {
    return this.serial(() => this.read());
  }

  /** Installs, adopts or updates untouched copies in every enabled harness folder. */
  sync(): Promise<SkillPackStatus> {
    return this.serial(async () => {
      if (this.allowed) {
        const off = this.disabled();
        for (const root of skillRoots(this.opts.home)) {
          // Off means no untouched copies stay behind, even if an earlier switch-off was interrupted.
          const run = off.has(root.harness) ? this.removeRoot(root.harness, root.path) : this.syncRoot(root.harness, root.path);
          await run.catch((e) => this.opts.log('warn', `skill pack: sync ${root.harness} failed: ${errorMessage(e)}`));
        }
      }
      return this.read();
    });
  }

  /** Switching a harness off removes the untouched copies; switching it on installs the pack again. */
  setEnabled(harness: SkillHarness, enabled: boolean): Promise<SkillPackStatus> {
    return this.serial(async () => {
      if (!this.allowed) throw new Error('Skill sync is off for this profile.');
      const root = skillRoots(this.opts.home).find((r) => r.harness === harness);
      if (!root) throw new Error(`Unknown skill harness: ${harness}`);
      const off = this.disabled();
      if (enabled) off.delete(harness);
      else off.add(harness);
      const current = this.opts.settings.get().skillPack ?? {};
      await this.opts.settings.update({ skillPack: { ...current, disabled: [...off] } });
      if (enabled) await this.syncRoot(harness, root.path);
      else await this.removeRoot(harness, root.path);
      return this.read();
    });
  }

  dismissNotice(): Promise<SkillPackStatus> {
    return this.serial(async () => {
      const current = this.opts.settings.get().skillPack ?? {};
      await this.opts.settings.update({ skillPack: { ...current, noticeSeen: true } });
      return this.read();
    });
  }

  private async available(root: string): Promise<boolean> {
    // Only harnesses that are set up: never create ~/.codex just to drop skills into it.
    try {
      return (await fs.stat(path.dirname(root))).isDirectory();
    } catch {
      return false;
    }
  }

  private async syncRoot(harness: SkillHarness, root: string): Promise<void> {
    if (!(await this.available(root))) return;
    const manifest = await readManifest(root);
    await recoverStaging(root, (name, hashes) => {
      const entry = manifest.skills[name];
      const files = this.bundle.get(name);
      return (!!entry && 'files' in entry && sameHashes(hashes, entry.files)) || (!!files && sameHashes(hashes, bundleHashes(files)));
    });
    const plans = await planRoot(root, manifest, this.bundle, this.version);
    let changed = false;
    let done = 0;
    let failure: Error | null = null;
    await ensureDir(root);
    // Each skill is recorded as soon as it lands, and the manifest is written even when a later one
    // fails, so a copy this sync already replaced is never mistaken for a local edit.
    try {
      for (const plan of plans) {
        const { files } = plan;
        const prev = manifest.skills[plan.name];
        try {
          if (plan.action === 'install' || plan.action === 'update') {
            await placeSkill(root, plan.name, files, plan.action === 'update' && prev && 'files' in prev ? prev.files : null);
            const adopted = plan.action === 'update' && prev && 'files' in prev && prev.adopted;
            manifest.skills[plan.name] = { files: bundleHashes(files), version: this.version, ...(adopted ? { adopted: true as const } : {}) };
            changed = true;
            done++;
          } else if (plan.action === 'adopt') {
            // Hand-installed (no record, or a tombstone) stays the user's; a record that only lagged stays Vocs Code's.
            const owned = prev && 'files' in prev;
            const kept = owned ? prev.version : 0;
            const adopted = owned ? prev.adopted : true;
            manifest.skills[plan.name] = { files: bundleHashes(files), version: Math.max(kept, this.version), ...(adopted ? { adopted: true as const } : {}) };
            changed = true;
          } else if (plan.action === 'tombstone') {
            manifest.skills[plan.name] = { removed: true };
            changed = true;
          }
        } catch (e) {
          if (!(e instanceof ChangedOnDisk)) failure ??= e instanceof Error ? e : new Error(String(e));
        }
      }
      // Skills a newer pack dropped: remove the untouched ones, hand edited ones back to the user.
      for (const [name, entry] of Object.entries(manifest.skills)) {
        if (this.bundle.has(name)) continue;
        // A newer pack's skill this older app has never heard of: not retired, just left alone.
        if ('files' in entry && entry.version > this.version) continue;
        if ('removed' in entry && entry.retired !== undefined) continue;
        if ('files' in entry && !entry.adopted) {
          const cur = await hashDir(path.join(root, name));
          if (cur && cur !== FOREIGN && sameHashes(cur, entry.files)) {
            const gone = await removeUntouched(root, name, entry.files).then(() => true, (e) => e instanceof ChangedOnDisk);
            if (!gone) continue; // still Vocs Code's: retried on the next sync
          }
        }
        // Keep a tombstone so an older app that still bundles it does not reinstall it.
        manifest.skills[name] = { removed: true, retired: this.version };
        changed = true;
      }
      if (this.version > manifest.version) {
        manifest.version = this.version;
        changed = true;
      }
    } finally {
      if (changed) await writeJson(path.join(root, SKILL_PACK_MANIFEST), manifest);
    }
    if (done) this.opts.log('info', `skill pack: ${harness} — wrote ${done} skill(s), pack v${this.version}`);
    if (failure) throw failure;
  }

  private async removeRoot(harness: SkillHarness, root: string): Promise<void> {
    if (!(await this.available(root))) return;
    const manifest = await readManifest(root);
    await recoverStaging(root, (name, hashes) => {
      const entry = manifest.skills[name];
      const files = this.bundle.get(name);
      return (!!entry && 'files' in entry && sameHashes(hashes, entry.files)) || (!!files && sameHashes(hashes, bundleHashes(files)));
    });
    if (!Object.keys(manifest.skills).length) return;
    const inFlight = await movedAside(root);
    let removed = 0;
    let failure: Error | null = null;
    try {
      for (const [name, entry] of Object.entries(manifest.skills)) {
        if ('removed' in entry) {
          delete manifest.skills[name];
          continue;
        }
        if (entry.adopted) {
          delete manifest.skills[name];
          continue;
        }
        const cur = await hashDir(path.join(root, name));
        if (cur === null) {
          if (!inFlight.has(name)) delete manifest.skills[name];
        } else if (cur !== FOREIGN && sameHashes(cur, entry.files)) {
          try {
            await removeUntouched(root, name, entry.files);
            delete manifest.skills[name];
            removed++;
          } catch (e) {
            if (!(e instanceof ChangedOnDisk)) failure ??= e instanceof Error ? e : new Error(String(e));
          }
        }
        // Edited copies stay, and stay recorded as Vocs Code's so they keep showing as modified.
      }
    } finally {
      if (Object.keys(manifest.skills).length) await writeJson(path.join(root, SKILL_PACK_MANIFEST), manifest);
      else await fs.rm(path.join(root, SKILL_PACK_MANIFEST), { force: true });
    }
    if (removed) this.opts.log('info', `skill pack: ${harness} switched off — removed ${removed} untouched skill(s)`);
    if (failure) throw failure;
  }

  private async read(): Promise<SkillPackStatus> {
    const off = this.disabled();
    const harnesses: SkillPackHarnessStatus[] = [];
    for (const root of skillRoots(this.opts.home)) {
      const available = await this.available(root.path);
      const manifest = available ? await readManifest(root.path) : { pack: PACK_ID, version: 0, skills: {} };
      const plans = available ? await planRoot(root.path, manifest, this.bundle, this.version) : [];
      harnesses.push({
        harness: root.harness,
        label: root.label,
        enabled: !off.has(root.harness),
        available,
        root: root.path,
        skills: plans.map((p) => ({ name: p.name, state: p.state }))
      });
    }
    const installed = harnesses.some((h) => h.enabled && h.skills.some((s) => s.state === 'current'));
    return {
      allowed: this.allowed,
      version: this.version,
      harnesses,
      noticePending: this.allowed && installed && this.opts.settings.get().skillPack?.noticeSeen !== true
    };
  }
}
