import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { checkSkillPackVersion } from '../scripts/skill-pack-version.mjs';
import { resolveBase } from '../scripts/test-changed-scope.mjs';
import { bundleHash, SKILL_PACK_VERSION } from '../src/main/skill-pack-bundle';

const root = path.resolve(import.meta.dirname, '..');
const script = path.join(root, 'scripts/skill-pack-version.mjs');
const pack = 'resources/skills/vfixture/SKILL.md';
const bundle = 'src/main/skill-pack-bundle.ts';
// SHA-256 of vfixture/SKILL.md + NUL + the LF file's SHA-256 hex + NUL.
const original = '9e7d68731aa75bd258f1bf20f840b4c6e9f335c448f4fe0cc11873bab479ddf3';
const updated = 'b5f5ed8ae583de80f6e568ca970db4a6c536803c82db56f97505ff6d50acbf10';

function fixture() {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vocs-pack-version-'));
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=.git/no-hooks', '-c', 'core.autocrlf=false', ...args
  ], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const write = (rel: string, text: string) => {
    const file = path.join(cwd, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  const pin = (version: number, hash: string) => write(bundle,
    `export const SKILL_PACK_VERSION = ${version};\nexport const SKILL_PACK_HASH = '${hash}';\n`);
  const commit = (message: string) => {
    git('add', '.');
    git('commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const invoke = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {
    cwd, env: { ...process.env, VOCS_CODE_TEST_BASE: 'develop' }, encoding: 'utf8', timeout: 10_000
  });
  const cleanup = () => rmSync(cwd, { recursive: true, force: true });
  return { git, write, pin, commit, invoke, cleanup };
}

it.each([
  { version: 7, exitCode: 1 },
  { version: 6, exitCode: 1 },
  { version: 8, exitCode: 0 }
])('returns $exitCode for a changed pack pinned at candidate version $version', ({ version, exitCode }) => {
  const { git, write, pin, commit, invoke, cleanup } = fixture();
  try {
    git('init', '-b', 'develop');
    write(pack, 'Original\n');
    pin(7, original);
    const base = commit('Shared base');
    git('switch', '-c', 'feature');
    write(pack, 'Updated\n');
    pin(version, updated);
    commit('Changed pack and updated its hash pin');

    const result = invoke();
    expect(result.status, result.error?.message ?? result.stderr).toBe(exitCode);
    expect(JSON.parse(result.stdout)).toEqual({
      exitCode, base: { commit: base, hash: original, version: 7 }, candidate: { hash: updated, version }
    });
    if (version < 7) expect(result.stderr).toContain('Skill pack versions must never decrease');
    if (exitCode === 1) {
      expect(result.stderr).toContain(`base ${original} (version 7)`);
      expect(result.stderr).toContain(`candidate ${updated} (version ${version})`);
      expect(result.stderr).toContain('Bump SKILL_PACK_VERSION above 7');
    } else {
      expect(result.stderr).toBe('');
    }
  } finally {
    cleanup();
  }
});

it('passes an unrelated edit with no bump and compares to the fork point, not the base tip', () => {
  const { git, write, pin, commit, invoke, cleanup } = fixture();
  try {
    git('init', '-b', 'develop');
    write(pack, 'Original\r\n');
    pin(7, original);
    const fork = commit('Shared base');
    git('branch', 'feature');
    write(pack, 'Updated\n');
    pin(8, updated);
    const tip = commit('Upstream-only pack change');
    git('switch', 'feature');
    write('README.md', 'Unrelated edit\n');
    commit('Feature branch change');
    write(pack, 'Original\n'); // A worktree-only CRLF → LF conversion is not a pack change.
    write('resources/skills/housekeep/SKILL.md', 'Not bundled\n');
    write('resources/skills/vfixture/.hidden', 'Not bundled\n');

    const result = invoke();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      exitCode: 0, base: { commit: fork, hash: original, version: 7 }, candidate: { hash: original, version: 7 }
    });

    pin(6, original);
    const pinned = invoke(fork);
    expect(pinned.status, pinned.stderr).toBe(1);
    expect(pinned.stderr).toContain('Skill pack versions must never decrease');
    expect(JSON.parse(pinned.stdout)).toEqual({
      exitCode: 1, base: { commit: fork, hash: original, version: 7 }, candidate: { hash: original, version: 6 }
    });
    const againstTip = invoke(tip);
    expect(againstTip.status, againstTip.stderr).toBe(1);
    expect(JSON.parse(againstTip.stdout)).toMatchObject({ base: { commit: tip, hash: updated, version: 8 } });
  } finally {
    cleanup();
  }
});

it('reports input errors for an unknown ref, a base without a pack, and unrelated histories', () => {
  const { git, write, pin, commit, invoke, cleanup } = fixture();
  try {
    git('init', '-b', 'develop');
    write('README.md', 'Before the pack existed\n');
    const base = commit('No pack');
    git('switch', '-c', 'feature');
    write(pack, 'Original\n');
    pin(7, original);
    commit('Add the pack');

    const missingRef = invoke('unknown-ref');
    expect(missingRef.status, missingRef.stderr).toBe(2);
    expect(JSON.parse(missingRef.stdout)).toEqual({ exitCode: 2 });
    expect(missingRef.stderr).toContain('Base ref "unknown-ref" does not resolve');

    const missingPack = invoke();
    expect(missingPack.status, missingPack.stderr).toBe(2);
    expect(JSON.parse(missingPack.stdout)).toEqual({ exitCode: 2 });
    expect(missingPack.stderr).toContain(`Base ${base} has no bundled skill pack`);

    git('switch', '--orphan', 'unrelated');
    write('README.md', 'Unrelated history\n');
    commit('Separate history');
    const noFork = invoke();
    expect(noFork.status, noFork.stderr).toBe(2);
    expect(JSON.parse(noFork.stdout)).toEqual({ exitCode: 2 });
    expect(noFork.stderr).toContain('Cannot resolve a merge base');
  } finally {
    cleanup();
  }
});

it('returns exit 2 when the base has a pack but no bundle version source', () => {
  const { git, write, pin, commit, invoke, cleanup } = fixture();
  try {
    git('init', '-b', 'develop');
    write(pack, 'Original\n');
    const base = commit('Pack without version source');
    git('switch', '-c', 'feature');
    pin(7, original);
    commit('Add the bundle version source');

    const result = invoke();
    expect(result.status, result.stderr).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual({ exitCode: 2 });
    expect(result.stderr).toContain(`Base ${base} has no ${bundle}`);
  } finally {
    cleanup();
  }
});

const baseRef = process.env.VOCS_CODE_TEST_BASE || 'origin/develop';
const baseUnavailable = !resolveBase(root, baseRef);
it.skipIf(baseUnavailable)(`checks the real skill pack against the merge base (requires a resolvable ${baseRef})`, () => {
  const result = checkSkillPackVersion(root);
  expect(result.exitCode, 'diagnostic' in result ? result.diagnostic : undefined).toBe(0);
  expect(result).toMatchObject({ candidate: { hash: bundleHash(), version: SKILL_PACK_VERSION } });
});
