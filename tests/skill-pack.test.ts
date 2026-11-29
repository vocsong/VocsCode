import { promises as fs, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeSettings } from '../src/main/settings';
import { BUNDLED_SKILL_PACK, SKILL_PACK_HASH, SKILL_PACK_VERSION, bundleHash, type SkillPackBundle } from '../src/main/skill-pack-bundle';
import { SkillPackService, skillSyncAllowed } from '../src/main/skill-pack';
import { SKILL_PACK_MANIFEST, type SkillPackStatus } from '../src/shared/skill-pack';
import type { AppSettings, SkillHarness } from '../src/shared/types';

let home: string;
const savedEnv = { ...process.env };

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'vocs-skill-pack-'));
  for (const k of ['CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'CODEX_HOME']) delete process.env[k];
});

afterEach(async () => {
  process.env = { ...savedEnv };
  await rm(home, { recursive: true, force: true });
});

const roots: Record<SkillHarness, () => string> = {
  claude: () => path.join(home, '.claude', 'skills'),
  codex: () => path.join(home, '.codex', 'skills'),
  pi: () => path.join(home, '.pi', 'agent', 'skills')
};

/** Harness homes exist (set up); their skills folders don't yet. */
async function setUp(...harnesses: SkillHarness[]): Promise<void> {
  for (const h of harnesses) await fs.mkdir(path.dirname(roots[h]()), { recursive: true });
}

function memorySettings(initial: Partial<AppSettings> = {}) {
  let s = normalizeSettings(initial);
  return { get: () => s, update: async (patch: Partial<AppSettings>) => (s = normalizeSettings({ ...s, ...patch })) };
}

function pack(version: number, files: Record<string, Record<string, string>>): SkillPackBundle {
  return new Map(Object.entries(files).map(([name, f]) => [name, new Map(Object.entries(f))]));
}

const V1 = pack(1, { vone: { 'SKILL.md': '---\nname: vone\ndescription: one\n---\nbody v1\n' }, vtwo: { 'SKILL.md': '---\nname: vtwo\n---\nv1\n', 'ref.md': 'ref v1\n' } });
const V2 = pack(2, { vone: { 'SKILL.md': '---\nname: vone\ndescription: one\n---\nbody v2\n' }, vtwo: { 'SKILL.md': '---\nname: vtwo\n---\nv2\n' } });

function service(bundle: SkillPackBundle, version: number, settings = memorySettings()) {
  return new SkillPackService({ settings, log: () => undefined, allowed: true, home, bundle, version });
}

function states(status: SkillPackStatus, harness: SkillHarness): Record<string, string> {
  return Object.fromEntries(status.harnesses.find((h) => h.harness === harness)!.skills.map((s) => [s.name, s.state]));
}

const read = (h: SkillHarness, rel: string) => fs.readFile(path.join(roots[h](), rel), 'utf8');
const present = async (p: string) => fs.stat(p).then(() => true, () => false);

describe('bundled pack', () => {
  it('embeds every v* skill folder with LF text', () => {
    const folders = readdirSync(path.resolve(__dirname, '..', 'resources', 'skills'), { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^v[a-z]+$/.test(e.name)).map((e) => e.name).sort();
    expect([...BUNDLED_SKILL_PACK.keys()]).toEqual(folders);
    expect(BUNDLED_SKILL_PACK.get('vverify')?.has('benchmark.md')).toBe(true);
    for (const files of BUNDLED_SKILL_PACK.values()) for (const text of files.values()) expect(text).not.toContain('\r');
  });

  it('pins its content to the pack version (edit a skill → bump SKILL_PACK_VERSION and update SKILL_PACK_HASH)', () => {
    expect({ version: SKILL_PACK_VERSION, hash: bundleHash() }).toEqual({ version: SKILL_PACK_VERSION, hash: SKILL_PACK_HASH });
  });
});

describe('skill pack sync', () => {
  it('installs into set-up harnesses only, and records what it wrote', async () => {
    await setUp('claude', 'pi');
    const status = await service(V1, 1).sync();
    expect(await read('claude', 'vtwo/ref.md')).toBe('ref v1\n');
    expect(await read('pi', 'vone/SKILL.md')).toContain('body v1');
    expect(await present(path.join(home, '.codex'))).toBe(false); // never creates a harness home
    expect(states(status, 'claude')).toEqual({ vone: 'current', vtwo: 'current' });
    expect(status.harnesses.find((h) => h.harness === 'codex')).toMatchObject({ available: false, skills: [] });
    const manifest = JSON.parse(await read('claude', SKILL_PACK_MANIFEST));
    expect(manifest.version).toBe(1);
    expect(Object.keys(manifest.skills.vtwo.files).sort()).toEqual(['SKILL.md', 'ref.md']);
    expect(status.noticePending).toBe(true);
  });

  it('honours CLAUDE_CONFIG_DIR, CODEX_HOME and PI_CODING_AGENT_DIR', async () => {
    const codexHome = path.join(home, 'elsewhere', 'codex');
    await fs.mkdir(codexHome, { recursive: true });
    process.env.CODEX_HOME = codexHome;
    await service(V1, 1).sync();
    expect(await fs.readFile(path.join(codexHome, 'skills', 'vone', 'SKILL.md'), 'utf8')).toContain('body v1');
  });

  it('adopts an identical hand-installed copy and leaves a different same-named folder alone', async () => {
    await setUp('claude');
    await fs.mkdir(path.join(roots.claude(), 'vone'), { recursive: true });
    await fs.writeFile(path.join(roots.claude(), 'vone', 'SKILL.md'), '---\r\nname: vone\r\ndescription: one\r\n---\r\nbody v1\r\n'); // CRLF checkout
    await fs.mkdir(path.join(roots.claude(), 'vtwo'), { recursive: true });
    await fs.writeFile(path.join(roots.claude(), 'vtwo', 'SKILL.md'), 'my own vtwo\n');
    const status = await service(V1, 1).sync();
    expect(states(status, 'claude')).toEqual({ vone: 'current', vtwo: 'conflict' });
    expect(await read('claude', 'vtwo/SKILL.md')).toBe('my own vtwo\n');
    expect(await present(path.join(roots.claude(), 'vtwo', 'ref.md'))).toBe(false);
    // Still not ours after an update either.
    expect(states(await service(V2, 2).sync(), 'claude').vtwo).toBe('conflict');
    expect(await read('claude', 'vtwo/SKILL.md')).toBe('my own vtwo\n');
  });

  it('updates untouched copies to a newer pack, never edited ones, and drops files the pack no longer has', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    await fs.appendFile(path.join(roots.claude(), 'vone', 'SKILL.md'), 'my note\n');
    expect(states(await service(V2, 2).status(), 'claude')).toEqual({ vone: 'modified', vtwo: 'outdated' });
    const after = await service(V2, 2).sync();
    expect(states(after, 'claude')).toEqual({ vone: 'modified', vtwo: 'current' });
    expect(await read('claude', 'vone/SKILL.md')).toContain('body v1\nmy note\n');
    expect(await read('claude', 'vtwo/SKILL.md')).toContain('v2');
    expect(await present(path.join(roots.claude(), 'vtwo', 'ref.md'))).toBe(false);
  });

  it('never downgrades: an older app leaves a newer pack in place (dev build next to the installed app)', async () => {
    await setUp('claude');
    await service(V2, 2).sync();
    const older = await service(V1, 1).sync();
    expect(await read('claude', 'vone/SKILL.md')).toContain('body v2');
    expect(JSON.parse(await read('claude', SKILL_PACK_MANIFEST)).version).toBe(2);
    expect(states(older, 'claude')).toEqual({ vone: 'current', vtwo: 'current' });
  });

  it('respects a deleted skill: not reinstalled on the next sync', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    await rm(path.join(roots.claude(), 'vone'), { recursive: true });
    const again = await service(V1, 1).sync();
    expect(states(again, 'claude').vone).toBe('removed');
    expect(await present(path.join(roots.claude(), 'vone'))).toBe(false);
    expect(states(await service(V2, 2).sync(), 'claude').vone).toBe('removed');
    expect(await present(path.join(roots.claude(), 'vone'))).toBe(false);
  });

  it('treats a linked skill folder as someone else’s', async () => {
    await setUp('claude');
    const target = path.join(home, 'dotfiles', 'vone');
    await fs.mkdir(target, { recursive: true });
    await fs.writeFile(path.join(target, 'SKILL.md'), '---\nname: vone\ndescription: one\n---\nbody v1\n');
    await fs.mkdir(roots.claude(), { recursive: true });
    await fs.symlink(target, path.join(roots.claude(), 'vone'), 'junction');
    const status = await service(V1, 1).sync();
    expect(states(status, 'claude').vone).toBe('conflict');
    expect((await fs.lstat(path.join(roots.claude(), 'vone'))).isSymbolicLink()).toBe(true);
  });

  it('switching a harness off removes untouched copies, keeps edited ones, and switching on reinstalls', async () => {
    await setUp('claude', 'codex');
    const settings = memorySettings();
    const svc = service(V1, 1, settings);
    await svc.sync();
    await fs.appendFile(path.join(roots.codex(), 'vtwo', 'SKILL.md'), 'edited\n');
    const off = await svc.setEnabled('codex', false);
    expect(settings.get().skillPack?.disabled).toEqual(['codex']);
    expect(await present(path.join(roots.codex(), 'vone'))).toBe(false);
    expect(await read('codex', 'vtwo/SKILL.md')).toContain('edited');
    expect(off.harnesses.find((h) => h.harness === 'codex')).toMatchObject({ enabled: false });
    expect(states(off, 'codex')).toEqual({ vone: 'missing', vtwo: 'modified' });
    // Startup sync skips a switched-off harness; Claude is untouched by the Codex switch.
    await svc.sync();
    expect(await present(path.join(roots.codex(), 'vone'))).toBe(false);
    expect(await read('claude', 'vone/SKILL.md')).toContain('body v1');
    const on = await svc.setEnabled('codex', true);
    expect(settings.get().skillPack?.disabled).toBeUndefined();
    expect(states(on, 'codex')).toEqual({ vone: 'current', vtwo: 'modified' });
  });

  it('switching off also forgets deleted skills, so switching on brings them back', async () => {
    await setUp('pi');
    const svc = service(V1, 1);
    await svc.sync();
    await rm(path.join(roots.pi(), 'vone'), { recursive: true });
    await svc.sync();
    await svc.setEnabled('pi', false);
    expect(await present(path.join(roots.pi(), SKILL_PACK_MANIFEST))).toBe(false);
    expect(states(await svc.setEnabled('pi', true), 'pi').vone).toBe('current');
  });

  it('removes untouched skills a newer pack retired, and hands edited ones back', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    await fs.appendFile(path.join(roots.claude(), 'vtwo', 'SKILL.md'), 'mine now\n');
    // Pack 3 retires vone and vtwo: untouched vone is removed; edited vtwo stays with the edit.
    await service(pack(3, { vthree: { 'SKILL.md': 'new\n' } }), 3).sync();
    expect(await present(path.join(roots.claude(), 'vone'))).toBe(false);
    expect(await read('claude', 'vtwo/SKILL.md')).toContain('mine now');
    const manifest = JSON.parse(await read('claude', SKILL_PACK_MANIFEST));
    expect(manifest.skills).toMatchObject({ vone: { removed: true, retired: 3 }, vtwo: { removed: true, retired: 3 }, vthree: { version: 3 } });
  });

  it('shows the notice until dismissed, and not for switched-off or unavailable harnesses', async () => {
    const settings = memorySettings();
    const svc = service(V1, 1, settings);
    expect((await svc.sync()).noticePending).toBe(false); // nothing set up, nothing installed
    await setUp('claude');
    expect((await svc.sync()).noticePending).toBe(true);
    const dismissed = await svc.dismissNotice();
    expect(dismissed.noticePending).toBe(false);
    expect(settings.get().skillPack?.noticeSeen).toBe(true);
  });

  it('writes nothing when sync is not allowed for this profile', async () => {
    await setUp('claude');
    const svc = new SkillPackService({ settings: memorySettings(), log: () => undefined, allowed: false, home, bundle: V1, version: 1 });
    const status = await svc.sync();
    expect(status).toMatchObject({ allowed: false, noticePending: false });
    expect(await present(roots.claude())).toBe(false);
    await expect(svc.setEnabled('claude', false)).rejects.toThrow('Skill sync is off for this profile.');
  });
});

describe('skill pack failure recovery', () => {
  afterEach(() => vi.restoreAllMocks());
  const leftovers = async (root: string) => (await fs.readdir(root)).filter((n) => n.startsWith('.vocs-code-stage') || n.startsWith('.vocs-code-old'));

  it('an interrupted install leaves nothing half-written, and the next sync installs it', async () => {
    await setUp('claude');
    const rename = fs.rename.bind(fs);
    let failed = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!failed && String(to).endsWith(path.sep + 'vone')) {
        failed = true;
        throw Object.assign(new Error('EPERM: simulated'), { code: 'EPERM' });
      }
      return rename(from, to);
    });
    await service(V1, 1).sync();
    expect(failed).toBe(true);
    expect(await present(path.join(roots.claude(), 'vone'))).toBe(false);
    expect(await leftovers(roots.claude())).toEqual([]);
    vi.restoreAllMocks();
    expect(states(await service(V1, 1).sync(), 'claude')).toEqual({ vone: 'current', vtwo: 'current' });
  });

  it('an interrupted update keeps the old copy in place and retries next time', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.vocs-code-stage-vone')) throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
      return rename(from, to);
    });
    const failed = await service(V2, 2).sync();
    expect(await read('claude', 'vone/SKILL.md')).toContain('body v1');
    expect(states(failed, 'claude').vone).toBe('outdated');
    expect(await leftovers(roots.claude())).toEqual([]);
    vi.restoreAllMocks();
    expect(states(await service(V2, 2).sync(), 'claude').vone).toBe('current');
    expect(await read('claude', 'vone/SKILL.md')).toContain('body v2');
  });

  it('after a crash mid-swap, the copy moved aside goes back instead of counting as deleted', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    await fs.rename(path.join(roots.claude(), 'vone'), path.join(roots.claude(), '.vocs-code-old-vone-123-1-1'));
    await fs.mkdir(path.join(roots.claude(), '.vocs-code-stage-vtwo-123-1-2'));
    const old = new Date(Date.now() - 60 * 60_000); // staging from an instance that died an hour ago
    for (const n of ['.vocs-code-old-vone-123-1-1', '.vocs-code-stage-vtwo-123-1-2']) await fs.utimes(path.join(roots.claude(), n), old, old);
    const status = await service(V1, 1).sync();
    expect(states(status, 'claude')).toEqual({ vone: 'current', vtwo: 'current' });
    expect(await read('claude', 'vone/SKILL.md')).toContain('body v1');
    expect(await leftovers(roots.claude())).toEqual([]);
  });

  it('a manifest that cannot be written is recovered on the next sync without treating the copies as foreign', async () => {
    await setUp('claude');
    await fs.mkdir(path.join(roots.claude(), SKILL_PACK_MANIFEST), { recursive: true }); // blocks the write
    const logs: string[] = [];
    const svc = new SkillPackService({ settings: memorySettings(), log: (_l, m) => logs.push(m), allowed: true, home, bundle: V1, version: 1 });
    await svc.sync();
    expect(logs.some((m) => m.includes('sync claude failed'))).toBe(true);
    expect(await read('claude', 'vone/SKILL.md')).toContain('body v1');
    await rm(path.join(roots.claude(), SKILL_PACK_MANIFEST), { recursive: true });
    const healed = await svc.sync();
    expect(states(healed, 'claude')).toEqual({ vone: 'current', vtwo: 'current' });
    expect(Object.keys(JSON.parse(await read('claude', SKILL_PACK_MANIFEST)).skills).sort()).toEqual(['vone', 'vtwo']);
  });
});

describe('skill pack review regressions', () => {
  afterEach(() => vi.restoreAllMocks());

  /** Saves an edit at the last moment before Vocs Code's move — after it planned, before it acted. */
  function editJustBeforeMove(name: string, root: () => string) {
    const rename = fs.rename.bind(fs);
    let edited = false;
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!edited && String(from) === path.join(root(), name)) {
        edited = true;
        await fs.appendFile(path.join(root(), name, 'SKILL.md'), 'saved mid-sync\n');
      }
      return rename(from, to);
    });
    return () => edited;
  }

  it('an edit saved between planning and an update is kept, not overwritten', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    const edited = editJustBeforeMove('vone', roots.claude);
    const status = await service(V2, 2).sync();
    expect(edited()).toBe(true);
    expect(await read('claude', 'vone/SKILL.md')).toContain('body v1\nsaved mid-sync\n');
    expect(states(status, 'claude').vone).toBe('modified');
    expect(await read('claude', 'vtwo/SKILL.md')).toContain('v2');
  });

  it('an edit saved between planning and a switch-off is kept, not deleted', async () => {
    await setUp('codex');
    const svc = service(V1, 1);
    await svc.sync();
    const edited = editJustBeforeMove('vone', roots.codex);
    const off = await svc.setEnabled('codex', false);
    expect(edited()).toBe(true);
    expect(await read('codex', 'vone/SKILL.md')).toContain('saved mid-sync');
    expect(states(off, 'codex')).toEqual({ vone: 'modified', vtwo: 'missing' });
  });

  it('an interrupted switch-off is finished by the next startup sync', async () => {
    await setUp('pi');
    const settings = memorySettings();
    const svc = service(V1, 1, settings);
    await svc.sync();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).includes('.vocs-code-old-')) throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
      return rename(from, to);
    });
    await expect(svc.setEnabled('pi', false)).rejects.toThrow('EBUSY');
    expect(settings.get().skillPack?.disabled).toEqual(['pi']);
    expect(await present(path.join(roots.pi(), 'vone'))).toBe(true);
    vi.restoreAllMocks();
    await svc.sync();
    expect(await present(path.join(roots.pi(), 'vone'))).toBe(false);
    expect(await present(path.join(roots.pi(), 'vtwo'))).toBe(false);
  });

  it('when one update fails, the copies already updated are recorded as Vocs Code’s new version', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.vocs-code-stage-vtwo')) throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
      return rename(from, to);
    });
    await service(V2, 2).sync();
    const manifest = JSON.parse(await read('claude', SKILL_PACK_MANIFEST));
    expect(manifest.skills.vone.version).toBe(2);
    expect(manifest.skills.vtwo.version).toBe(1);
    vi.restoreAllMocks();
    const status = await service(V2, 2).status();
    expect(states(status, 'claude')).toEqual({ vone: 'current', vtwo: 'outdated' });
  });

  it('a copy restored to exactly what Vocs Code wrote still gets the update it missed while edited', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    const file = path.join(roots.claude(), 'vone', 'SKILL.md');
    const original = await fs.readFile(file, 'utf8');
    await fs.appendFile(file, 'temporary edit\n');
    await service(V2, 2).sync(); // vone skipped as edited; vtwo moves to v2
    await fs.writeFile(file, original);
    expect(states(await service(V2, 2).status(), 'claude').vone).toBe('outdated');
    await service(V2, 2).sync();
    expect(await read('claude', 'vone/SKILL.md')).toContain('body v2');
  });
});

describe('skill pack standards-review regressions', () => {
  afterEach(() => vi.restoreAllMocks());

  it('recovery leaves alone a folder that only resembles a staging name', async () => {
    await setUp('claude');
    const lookalike = path.join(roots.claude(), '.vocs-code-stage-vone-user-backup');
    await fs.mkdir(lookalike, { recursive: true });
    await fs.writeFile(path.join(lookalike, 'notes.txt'), 'mine\n');
    await service(V1, 1).sync();
    expect(await fs.readFile(path.join(lookalike, 'notes.txt'), 'utf8')).toBe('mine\n');
  });

  it('a hand-installed identical copy is kept up to date but never deleted by switching off', async () => {
    await setUp('codex');
    await fs.mkdir(path.join(roots.codex(), 'vone'), { recursive: true });
    await fs.writeFile(path.join(roots.codex(), 'vone', 'SKILL.md'), V1.get('vone')!.get('SKILL.md')!);
    const svc = service(V1, 1);
    await svc.sync();
    expect(JSON.parse(await read('codex', SKILL_PACK_MANIFEST)).skills.vone.adopted).toBe(true);
    await service(V2, 2).sync();
    expect(await read('codex', 'vone/SKILL.md')).toContain('body v2');
    expect(JSON.parse(await read('codex', SKILL_PACK_MANIFEST)).skills.vone.adopted).toBe(true);
    await service(V2, 2).setEnabled('codex', false);
    expect(await read('codex', 'vone/SKILL.md')).toContain('body v2'); // still there: it was the user's
    expect(await present(path.join(roots.codex(), 'vtwo'))).toBe(false); // Vocs Code's own copy went
  });

  it('an older app does not retire a skill that only a newer pack has', async () => {
    await setUp('claude');
    const V2plus = pack(2, { ...Object.fromEntries([...V2].map(([n, m]) => [n, Object.fromEntries(m)])), vthree: { 'SKILL.md': 'new in v2\n' } });
    await service(V2plus, 2).sync();
    await service(V1, 1).sync();
    expect(await read('claude', 'vthree/SKILL.md')).toBe('new in v2\n');
    expect(JSON.parse(await read('claude', SKILL_PACK_MANIFEST)).skills.vthree.version).toBe(2);
  });

  it('a failure while re-checking a moved copy puts it back', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    const readdir = fs.readdir.bind(fs) as typeof fs.readdir;
    vi.spyOn(fs, 'readdir').mockImplementation((async (p: Parameters<typeof fs.readdir>[0], o?: unknown) => {
      if (String(p).includes('.vocs-code-old-vone')) throw Object.assign(new Error('EIO: simulated'), { code: 'EIO' });
      return (readdir as (p: unknown, o?: unknown) => Promise<unknown>)(p, o);
    }) as unknown as typeof fs.readdir);
    await service(V2, 2).sync();
    vi.restoreAllMocks();
    expect(await read('claude', 'vone/SKILL.md')).toContain('body v1');
    expect((await fs.readdir(roots.claude())).filter((n) => n.startsWith('.vocs-code-'))).toEqual([SKILL_PACK_MANIFEST]);
  });
});

describe('skill pack round-2 regressions', () => {
  it('a fresh mid-swap folder (maybe another running instance) is neither recovered nor counted as a deletion', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    const fresh = `9-${Date.now()}`;
    await fs.rename(path.join(roots.claude(), 'vone'), path.join(roots.claude(), `.vocs-code-old-vone-${fresh}-1`));
    const live = path.join(roots.claude(), `.vocs-code-stage-vtwo-${fresh}-2`);
    const longAgo = new Date(Date.now() - 24 * 60 * 60_000);
    await fs.utimes(path.join(roots.claude(), `.vocs-code-old-vone-${fresh}-1`), longAgo, longAgo); // a rename keeps the old mtime
    await fs.mkdir(live);
    const status = await service(V1, 1).sync();
    expect(states(status, 'claude').vone).toBe('missing');
    expect(await present(live)).toBe(true);
    expect(JSON.parse(await read('claude', SKILL_PACK_MANIFEST)).skills.vone.files).toBeTruthy(); // no tombstone
    // An hour later (the tag carries the time): recovered.
    await fs.rename(path.join(roots.claude(), `.vocs-code-old-vone-${fresh}-1`), path.join(roots.claude(), `.vocs-code-old-vone-9-${Date.now() - 60 * 60_000}-1`));
    expect(states(await service(V1, 1).sync(), 'claude').vone).toBe('current');
  });

  it('a skill a newer pack retired is not reinstalled by an older app, and comes back if a later pack ships it', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    await service(pack(2, { vone: Object.fromEntries(V2.get('vone')!) }), 2).sync(); // v2 retires vtwo
    expect(await present(path.join(roots.claude(), 'vtwo'))).toBe(false);
    expect(JSON.parse(await read('claude', SKILL_PACK_MANIFEST)).skills.vtwo).toEqual({ removed: true, retired: 2 });
    expect(states(await service(V1, 1).sync(), 'claude').vtwo).toBe('removed');
    expect(await present(path.join(roots.claude(), 'vtwo'))).toBe(false);
    const V3 = pack(3, { vone: Object.fromEntries(V2.get('vone')!), vtwo: { 'SKILL.md': 'vtwo is back\n' } });
    expect(states(await service(V3, 3).sync(), 'claude').vtwo).toBe('current');
    expect(await read('claude', 'vtwo/SKILL.md')).toBe('vtwo is back\n');
  });
});

describe('skill pack round-3 regressions', () => {
  afterEach(() => vi.restoreAllMocks());
  const hourAgo = () => `9-${Date.now() - 60 * 60_000}`;
  const kept = async (root: string) => (await fs.readdir(root)).filter((n) => n.startsWith('.vocs-code-kept-'));

  it('recovery keeps a moved-aside folder that holds edits, even when the destination exists again', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    const aside = path.join(roots.claude(), `.vocs-code-old-vone-${hourAgo()}-1`);
    await fs.cp(path.join(roots.claude(), 'vone'), aside, { recursive: true });
    await fs.appendFile(path.join(aside, 'SKILL.md'), 'important user edit\n');
    await service(V1, 1).sync();
    const [k] = await kept(roots.claude());
    expect(await fs.readFile(path.join(roots.claude(), k, 'SKILL.md'), 'utf8')).toContain('important user edit');
  });

  it('a write that lands in the moved-aside copy after the check is kept, not deleted', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(from).includes('.vocs-code-stage-vone') && String(to) === path.join(roots.claude(), 'vone')) {
        const aside = (await fs.readdir(roots.claude())).find((n) => n.startsWith('.vocs-code-old-vone-'))!;
        await fs.appendFile(path.join(roots.claude(), aside, 'SKILL.md'), 'late save through an open handle\n');
      }
      return rename(from, to);
    });
    await service(V2, 2).sync();
    vi.restoreAllMocks();
    expect(await read('claude', 'vone/SKILL.md')).toContain('body v2');
    const [k] = await kept(roots.claude());
    expect(await fs.readFile(path.join(roots.claude(), k, 'SKILL.md'), 'utf8')).toContain('late save through an open handle');
  });

  it('a retired skill whose removal failed stays Vocs Code’s and is removed on the next sync', async () => {
    await setUp('claude');
    await service(V1, 1).sync();
    const retiring = pack(2, { vone: Object.fromEntries(V2.get('vone')!) });
    const rename = fs.rename.bind(fs);
    vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).includes('.vocs-code-old-vtwo')) throw Object.assign(new Error('EBUSY: simulated'), { code: 'EBUSY' });
      return rename(from, to);
    });
    await service(retiring, 2).sync();
    expect(await present(path.join(roots.claude(), 'vtwo'))).toBe(true);
    expect(JSON.parse(await read('claude', SKILL_PACK_MANIFEST)).skills.vtwo.files).toBeTruthy();
    vi.restoreAllMocks();
    await service(retiring, 2).sync();
    expect(await present(path.join(roots.claude(), 'vtwo'))).toBe(false);
    expect(JSON.parse(await read('claude', SKILL_PACK_MANIFEST)).skills.vtwo).toEqual({ removed: true, retired: 2 });
  });

  it('switching off while a copy is moved aside keeps it Vocs Code’s, and a later sync finishes the removal', async () => {
    await setUp('pi');
    const svc = service(V1, 1);
    await svc.sync();
    const fresh = `9-${Date.now()}`;
    await fs.rename(path.join(roots.pi(), 'vone'), path.join(roots.pi(), `.vocs-code-old-vone-${fresh}-1`));
    await svc.setEnabled('pi', false);
    expect(JSON.parse(await read('pi', SKILL_PACK_MANIFEST)).skills.vone.files).toBeTruthy();
    await fs.rename(path.join(roots.pi(), `.vocs-code-old-vone-${fresh}-1`), path.join(roots.pi(), `.vocs-code-old-vone-${hourAgo()}-1`));
    await svc.sync(); // still off: recovery restores it, then the switch-off removes it
    expect(await present(path.join(roots.pi(), 'vone'))).toBe(false);
    expect((await fs.readdir(roots.pi())).filter((n) => n.startsWith('.vocs-code-'))).toEqual([]);
  });
});

describe('skillSyncAllowed', () => {
  it('is on for a normal profile, off for an isolated one unless opted in, and off when disabled', () => {
    expect(skillSyncAllowed({})).toBe(true);
    expect(skillSyncAllowed({ VOCS_CODE_USER_DATA: '/tmp/e2e' })).toBe(false);
    expect(skillSyncAllowed({ VOCS_CODE_USER_DATA: '/tmp/e2e', VOCS_CODE_SKILL_SYNC: '1' })).toBe(true);
    expect(skillSyncAllowed({ VOCS_CODE_SKILL_SYNC: '0' })).toBe(false);
  });
});

describe('skillPack settings', () => {
  it('keeps only real harnesses and a true noticeSeen', () => {
    const s = normalizeSettings({ skillPack: { disabled: ['codex', 'codex', 'native', 'pi'], noticeSeen: 'yes' } } as unknown as Partial<AppSettings>);
    expect(s.skillPack).toEqual({ disabled: ['codex', 'pi'] });
  });
});
