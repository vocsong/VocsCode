/** Offline Claude bundle smoke; does not certify other harnesses, the signed installer, or the in-app update flow. */
import { createHash } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { claudeHarnessCommands } from '../src/main/harness/claude-provider';
import { normalizeSettings } from '../src/main/settings';
import { SkillPackService } from '../src/main/skill-pack';
import { BUNDLED_SKILL_PACK, SKILL_PACK_VERSION, type SkillPackBundle } from '../src/main/skill-pack-bundle';
import { listSkills, parseFrontmatter, readSkillDoc } from '../src/main/skills';
import { slashEntries } from '../src/shared/harness-commands';
import { SKILL_PACK_MANIFEST, type SkillPackStatus } from '../src/shared/skill-pack';
import type { AppSettings } from '../src/shared/types';

let home: string;
let skillsDir: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), 'vocs-skill-pack-upgrade-'));
  for (const key of ['CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'CODEX_HOME']) vi.stubEnv(key, undefined);
  const claudeDir = path.join(home, '.claude');
  // Sync only writes into set-up harnesses. Start with no skills directory or manifest.
  await mkdir(claudeDir);
  skillsDir = path.join(claudeDir, 'skills');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function memorySettings(initial: Partial<AppSettings> = {}) {
  let s = normalizeSettings(initial);
  return { get: () => s, update: async (patch: Partial<AppSettings>) => (s = normalizeSettings({ ...s, ...patch })) };
}

function service(bundle: SkillPackBundle, version: number, settings = memorySettings()) {
  return new SkillPackService({ settings, log: () => undefined, allowed: true, home, bundle, version });
}

function claudeStates(status: SkillPackStatus) {
  return Object.fromEntries(status.harnesses.find((h) => h.harness === 'claude')?.skills.map((s) => [s.name, s.state]) ?? []);
}

async function readManifest(): Promise<unknown> {
  return JSON.parse(await readFile(path.join(skillsDir, SKILL_PACK_MANIFEST), 'utf8'));
}

it('installs every bundled skill and records its files in the Claude manifest', async () => {
  const status = await service(BUNDLED_SKILL_PACK, SKILL_PACK_VERSION).sync();
  expect(claudeStates(status)).toEqual(Object.fromEntries([...BUNDLED_SKILL_PACK.keys()].map((name) => [name, 'current'])));

  const entries = [];
  for (const [name, files] of BUNDLED_SKILL_PACK) {
    const hashes = [];
    for (const [relative, text] of files) {
      const bytes = await readFile(path.join(skillsDir, name, relative));
      expect(bytes.equals(Buffer.from(text)), `${name}/${relative}`).toBe(true);
      hashes.push([relative, createHash('sha256').update(bytes).digest('hex')]);
    }
    entries.push([name, { version: SKILL_PACK_VERSION, files: Object.fromEntries(hashes) }]);
  }
  const manifest = await readManifest();
  expect(manifest).toMatchObject({ version: SKILL_PACK_VERSION });
  expect(manifest).toHaveProperty('skills', Object.fromEntries(entries));
});

it('upgrades and discovers a managed Claude skill without rewriting a user edit', async () => {
  const previousVersion = SKILL_PACK_VERSION - 1;
  const currentFeature = BUNDLED_SKILL_PACK.get('vfeature');
  if (!currentFeature?.has('SKILL.md')) throw new Error('Bundled vfeature must have a SKILL.md');
  const previousDoc = '---\nname: vfeature\ndescription: Synthetic previous release\ndisable-model-invocation: true\n---\nPrevious instructions.\n';
  const previousPack = new Map(BUNDLED_SKILL_PACK);
  previousPack.set('vfeature', new Map(currentFeature).set('SKILL.md', previousDoc));

  const settings = memorySettings();
  await service(previousPack, previousVersion, settings).sync();
  const featureFile = path.join(skillsDir, 'vfeature', 'SKILL.md');
  const coreFile = path.join(skillsDir, 'vcore', 'SKILL.md');
  expect(await readManifest()).toMatchObject({ version: previousVersion, skills: { vfeature: { version: previousVersion } } });
  expect(await readFile(featureFile, 'utf8')).toBe(previousDoc);
  await appendFile(coreFile, '\r\nUser edit: keep these bytes.\r\n');
  const edited = await readFile(coreFile);

  const current = service(BUNDLED_SKILL_PACK, SKILL_PACK_VERSION, settings);
  expect(claudeStates(await current.status())).toMatchObject({ vfeature: 'outdated', vcore: 'modified' });
  expect(claudeStates(await current.sync())).toMatchObject({ vfeature: 'current', vcore: 'modified' });
  for (const [relative, text] of currentFeature) {
    const bytes = await readFile(path.join(skillsDir, 'vfeature', relative));
    expect(bytes.equals(Buffer.from(text)), `vfeature/${relative}`).toBe(true);
  }
  expect((await readFile(coreFile)).equals(edited)).toBe(true);
  expect(await readManifest()).toMatchObject({
    version: SKILL_PACK_VERSION,
    skills: { vfeature: { version: SKILL_PACK_VERSION }, vcore: { version: previousVersion } }
  });

  const claude = (await listSkills(home)).find((root) => root.harness === 'claude');
  expect(claude).toMatchObject({ path: skillsDir, exists: true });
  const feature = claude?.skills.find((s) => s.name === 'vfeature');
  const core = claude?.skills.find((s) => s.name === 'vcore');
  if (!feature || !core) throw new Error('Claude discovery must find vfeature and vcore');
  expect(feature.file).toBe(featureFile);
  expect(core.file).toBe(coreFile);

  // The app's disk catalog doesn't expose invocation flags. Check them in the discovered docs
  // using the app's frontmatter parser. Disabling model invocation does not hide a user slash command.
  const featureMeta = parseFrontmatter((await readSkillDoc(feature.path, home)).content);
  const coreMeta = parseFrontmatter((await readSkillDoc(core.path, home)).content);
  expect(featureMeta['disable-model-invocation']).not.toBe('true');
  expect(coreMeta['disable-model-invocation']).toBe('true');
  expect(featureMeta['user-invocable']).not.toBe('false');
  expect(coreMeta['user-invocable']).not.toBe('false');

  // The CLI supplies supportedCommands at runtime. Stand in only for that response; exercise
  // the app's actual Claude command mapping and slash menu without launching the CLI.
  const commands = claudeHarnessCommands([feature, core].map(({ name, description }) => ({ name, description, argumentHint: '' })));
  for (const name of ['vfeature', 'vcore']) {
    expect(slashEntries({ query: name, app: [], harness: commands })).toEqual([
      expect.objectContaining({ source: 'harness', kind: 'skill', label: `/${name}` })
    ]);
  }
});
