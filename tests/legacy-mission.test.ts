import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { retireLegacyMissionData } from '../src/main/legacy-mission';
import { normalizeSettings } from '../src/main/settings';
import type { AppSettings } from '../src/shared/types';
import { injectDiskFull } from './support/disk-full';

const MARKER = 'legacy-mission-v2.done';

const dirs: string[] = [];
async function userData(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'legacy-mission-'));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }).trim();
}

async function project(root: string): Promise<string> {
  const repo = path.join(root, 'repo');
  await fs.mkdir(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.test');
  await fs.writeFile(path.join(repo, '.gitignore'), '/.vocs-code/\n/out/\n/node_modules/\n');
  await fs.writeFile(path.join(repo, 'file.txt'), 'base');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  return repo;
}

function worktree(repo: string, branch: string): string {
  const cwd = path.join(repo, '.vocs-code', 'worktrees', branch.replace('/', '-'));
  git(repo, 'worktree', 'add', '-b', branch, cwd);
  return cwd;
}

function refs(repo: string): string[] {
  return git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');
}

describe('retired Mission data', () => {
  it('removes Mission records even for unindexed sessions, and removes the entire Assignments store', async () => {
    const root = await userData();
    const sessions = ['lead', 'unindexed'].map((id) => path.join(root, 'sessions', id));
    for (const session of sessions) {
      await fs.mkdir(session, { recursive: true });
      await fs.writeFile(path.join(session, 'transcript.jsonl'), '{}\n');
      await fs.writeFile(path.join(session, 'mission.json'), '{}');
    }
    const assignments = path.join(root, 'assignments');
    for (const part of ['records', 'audit', 'evidence']) {
      await fs.mkdir(path.join(assignments, part), { recursive: true });
      await fs.writeFile(path.join(assignments, part, 'a.json'), '{}');
    }

    const result = await retireLegacyMissionData(root);

    await expect(fs.stat(assignments)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const session of sessions) {
      await expect(fs.stat(path.join(session, 'mission.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(path.join(session, 'transcript.jsonl'), 'utf8')).toBe('{}\n');
    }
    expect(new Set(result.removed)).toEqual(new Set([assignments, ...sessions.map((dir) => path.join(dir, 'mission.json'))]));
    expect(await retireLegacyMissionData(root)).toEqual({ removed: [], kept: [] });
  });

  it('removes clean merged worktrees with ignored output without following a link inside node_modules', async () => {
    const root = await userData();
    const repo = await project(root);
    const merged = worktree(repo, 'mission/merged');
    const unrelated = worktree(repo, 'feature/merged');
    await fs.writeFile(path.join(merged, 'landed.txt'), 'work');
    git(merged, 'add', 'landed.txt');
    git(merged, 'commit', '-m', 'landed');
    git(repo, 'merge', '--ff-only', 'mission/merged');
    const target = path.join(root, 'linked target');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'keep.txt'), 'outside');
    await fs.mkdir(path.join(merged, 'out'));
    await fs.writeFile(path.join(merged, 'out', 'bundle.js'), 'generated');
    const deps = path.join(merged, 'node_modules', 'nested');
    await fs.mkdir(deps, { recursive: true });
    await fs.symlink(target, path.join(deps, 'cache-link'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(git(merged, 'status', '--porcelain')).toBe('');

    const result = await retireLegacyMissionData(root, undefined, [repo]);

    expect(result).toEqual({ removed: [merged], kept: [] });
    await expect(fs.stat(merged)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain('refs/heads/mission/merged');
    expect(refs(repo)).toEqual(['feature/merged', 'main']);
    expect(await fs.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('outside');
    expect(await fs.readFile(path.join(unrelated, 'file.txt'), 'utf8')).toBe('base');
  });

  it.each(['directory', 'file'])('keeps a merged worktree with an ignored nested .git %s', async (kind) => {
    const root = await userData();
    const repo = await project(root);
    const cwd = worktree(repo, 'mission/nested');
    const nested = path.join(cwd, 'out', 'nested');
    await fs.mkdir(nested, { recursive: true });
    git(nested, 'init', ...(kind === 'file' ? ['--separate-git-dir', path.join(root, 'nested.git')] : []));
    git(nested, 'config', 'user.name', 'Test');
    git(nested, 'config', 'user.email', 'test@example.test');
    git(nested, 'commit', '--allow-empty', '-m', 'local only');
    const head = git(nested, 'rev-parse', 'HEAD');
    expect(git(cwd, 'status', '--porcelain')).toBe('');

    const result = await retireLegacyMissionData(root, undefined, [repo]);

    expect(result).toEqual({ removed: [], kept: [`${cwd} (mission/nested): contains a nested Git repository (out/nested/.git)`] });
    expect(git(nested, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(repo, 'worktree', 'list', '--porcelain')).toContain('branch refs/heads/mission/nested');
  }, 15_000);

  it('skips both disk and Git cleanup on the second run after writing its marker', async () => {
    const root = await userData();
    const repo = await project(root);
    await retireLegacyMissionData(root, undefined, [repo]);
    const assignments = path.join(root, 'assignments');
    await fs.mkdir(assignments);
    const later = worktree(repo, 'mission/later');
    const logs: string[] = [];

    expect(await retireLegacyMissionData(root, (_level, msg) => logs.push(msg), [repo])).toEqual({ removed: [], kept: [] });
    expect(logs).toEqual([]);
    expect((await fs.stat(assignments)).isDirectory()).toBe(true);
    expect((await fs.stat(later)).isDirectory()).toBe(true);
    expect(refs(repo)).toContain('mission/later');
  });

  it('uses the recorded base and can retire a checkout that was itself a known project folder', async () => {
    const root = await userData();
    const repo = await project(root);
    const merged = worktree(repo, 'mission/merged');
    git(merged, 'commit', '--allow-empty', '-m', 'not in main');
    git(repo, 'branch', 'release-base', 'mission/merged');
    const session = path.join(root, 'sessions', 'lead');
    await fs.mkdir(session, { recursive: true });
    const record = path.join(session, 'mission.json');
    await fs.writeFile(record, JSON.stringify({
      v: 1, projectRoot: merged, baseBranch: 'release-base', leadBranch: 'mission/merged', leadWorktree: merged,
    }));

    const result = await retireLegacyMissionData(root, undefined, [merged]);

    expect(result.removed).toEqual([record, merged]);
    expect(result.kept).toEqual([]);
    expect(refs(repo)).toEqual(['main', 'release-base']);
    await expect(fs.stat(merged)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('logs a broken record and leaves a locked checkout alone', async () => {
    const root = await userData();
    const repo = await project(root);
    const locked = worktree(repo, 'mission/locked');
    git(repo, 'worktree', 'lock', locked);
    const session = path.join(root, 'sessions', 'lead');
    await fs.mkdir(session, { recursive: true });
    const record = path.join(session, 'mission.json');
    await fs.writeFile(record, '{invalid-json');
    const warnings: string[] = [];

    const result = await retireLegacyMissionData(root, (level, msg) => { if (level === 'warn') warnings.push(msg); }, [repo]);

    expect(result.removed).toEqual([record]);
    expect(result.kept).toEqual([expect.stringContaining(locked)]);
    expect(warnings).toEqual([expect.stringContaining(record), expect.stringContaining(locked)]);
    expect(await fs.readFile(path.join(locked, 'file.txt'), 'utf8')).toBe('base');
    expect(refs(repo)).toEqual(['main', 'mission/locked']);
    await expect(fs.stat(path.join(root, MARKER))).rejects.toMatchObject({ code: 'ENOENT' });

    git(repo, 'worktree', 'unlock', locked);
    expect(await retireLegacyMissionData(root, undefined, [repo])).toEqual({ removed: [locked], kept: [] });
    expect((await fs.stat(path.join(root, MARKER))).isFile()).toBe(true);
  });

  it('does not mark completion when Git fails inside a worktree', async () => {
    const root = await userData();
    const repo = await project(root);
    const cwd = worktree(repo, 'mission/bad-index');
    const index = git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
    const original = await fs.readFile(index);
    await fs.writeFile(index, Buffer.alloc(32));
    const logs: string[] = [];

    const result = await retireLegacyMissionData(root, (_level, msg) => logs.push(msg), [repo]);

    expect(result.removed).toEqual([]);
    expect(result.kept).toEqual([expect.stringContaining(cwd)]);
    expect(logs).toContainEqual(expect.stringMatching(/could not retire Mission data .*index/i));
    await expect(fs.stat(path.join(root, MARKER))).rejects.toMatchObject({ code: 'ENOENT' });
    await fs.writeFile(index, original);
    expect(await retireLegacyMissionData(root, undefined, [repo])).toEqual({ removed: [cwd], kept: [] });
    expect((await fs.stat(path.join(root, MARKER))).isFile()).toBe(true);
  }, 15_000);

  it('logs a marker write failure and leaves no marker until the retry succeeds', async () => {
    const root = await userData();
    const logs: string[] = [];
    const restore = await injectDiskFull();
    try {
      await retireLegacyMissionData(root, (_level, msg) => logs.push(msg));
    } finally {
      restore();
    }
    expect(logs).toEqual([expect.stringContaining('injected disk full')]);
    expect(await fs.readdir(root)).toEqual([]);
    await retireLegacyMissionData(root);
    expect((await fs.stat(path.join(root, MARKER))).isFile()).toBe(true);
  });

  it('reports dirty and unpushed worktrees but removes a fully pushed worktree without deleting its branch', async () => {
    const root = await userData();
    const repo = await project(root);
    const dirty = worktree(repo, 'mission/dirty');
    const ahead = worktree(repo, 'mission/ahead');
    const local = worktree(repo, 'mission/local');
    git(local, 'commit', '--allow-empty', '-m', 'local only');
    const pushed = worktree(repo, 'mission/pushed');
    const remote = path.join(root, 'remote.git');
    git(root, 'init', '--bare', remote);
    git(repo, 'remote', 'add', 'origin', remote);
    await fs.writeFile(path.join(dirty, 'note.txt'), 'local-only');
    for (const cwd of [ahead, pushed]) {
      await fs.writeFile(path.join(cwd, 'file.txt'), cwd === ahead ? 'ahead' : 'pushed');
      git(cwd, 'commit', '-am', 'publish');
      git(cwd, 'push', '-u', 'origin', 'HEAD');
    }
    git(ahead, 'commit', '--allow-empty', '-m', 'not pushed');
    const logs: string[] = [];

    const result = await retireLegacyMissionData(root, (_level, msg) => logs.push(msg), [repo]);

    expect(result.removed).toEqual([pushed]);
    const pushedKept = 'mission/pushed: pushed, not merged; branch kept';
    expect(result.kept).toHaveLength(4);
    expect(result.kept).toEqual(expect.arrayContaining([
      expect.stringContaining(dirty), expect.stringContaining(ahead), expect.stringContaining(local), pushedKept,
    ]));
    expect(logs.some((msg) => msg.includes('kept') && [dirty, ahead, local, pushedKept].every((label) => msg.includes(label)))).toBe(true);
    expect(await fs.readFile(path.join(dirty, 'note.txt'), 'utf8')).toBe('local-only');
    expect(await fs.readFile(path.join(ahead, 'file.txt'), 'utf8')).toBe('ahead');
    expect((await fs.stat(local)).isDirectory()).toBe(true);
    const marker = JSON.parse(await fs.readFile(path.join(root, MARKER), 'utf8'));
    expect(marker).toEqual({ completedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/), kept: result.kept });
    await expect(fs.stat(pushed)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(refs(repo)).toEqual(['main', 'mission/ahead', 'mission/dirty', 'mission/local', 'mission/pushed']);
  }, 15_000);

  it('lists local-only and ahead Mission branches without worktrees without deleting any refs', async () => {
    const root = await userData();
    const repo = await project(root);
    git(repo, 'branch', 'mission/merged');
    git(repo, 'switch', '-c', 'mission/orphan-ahead');
    git(repo, 'commit', '--allow-empty', '-m', 'published');
    const remote = path.join(root, 'remote.git');
    git(root, 'init', '--bare', remote);
    git(repo, 'remote', 'add', 'origin', remote);
    git(repo, 'push', '-u', 'origin', 'HEAD');
    git(repo, 'branch', '--track', 'mission/orphan-pushed', 'origin/mission/orphan-ahead');
    git(repo, 'commit', '--allow-empty', '-m', 'not published');
    git(repo, 'branch', 'mission/orphan-local');
    git(repo, 'branch', 'feature/unrelated');
    git(repo, 'branch', '--track', 'mission/orphan-local-upstream', 'feature/unrelated');
    expect(git(repo, 'rev-parse', '--symbolic-full-name', 'mission/orphan-local-upstream@{upstream}')).toBe('refs/heads/feature/unrelated');
    git(repo, 'switch', 'main');
    const before = refs(repo);
    const logs: string[] = [];

    const result = await retireLegacyMissionData(root, (_level, msg) => logs.push(msg), [repo]);

    expect(result.removed).toEqual([]);
    expect(result.kept).toEqual(['mission/orphan-ahead', 'mission/orphan-local', 'mission/orphan-local-upstream']
      .map((branch) => `${branch}: no worktree and unpushed commits; branch kept`));
    expect(logs).toEqual([expect.stringContaining(result.kept.join(', '))]);
    expect(refs(repo)).toEqual(before);
  }, 15_000);

  it('removes the coordination store and ownership receipts but keeps worktrees and delivery checkouts', async () => {
    const root = await userData();
    await fs.mkdir(path.join(root, 'missions', 'm_1'), { recursive: true });
    await fs.writeFile(path.join(root, 'missions', 'm_1', 'journal.jsonl'), '{}\n');
    await fs.mkdir(path.join(root, 'mission-process-ownership'), { recursive: true });
    await fs.writeFile(path.join(root, 'mission-process-ownership', 'a.intent.json'), '{}');
    await fs.mkdir(path.join(root, 'mission-workspaces', 'w_1'), { recursive: true });
    await fs.writeFile(path.join(root, 'mission-workspaces', 'w_1', 'work.txt'), 'unmerged');
    await fs.mkdir(path.join(root, 'mission-delivery'), { recursive: true });
    const logs: string[] = [];

    const result = await retireLegacyMissionData(root, (_level, message) => logs.push(message));

    await expect(fs.stat(path.join(root, 'missions'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(root, 'mission-process-ownership'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(root, 'mission-workspaces', 'w_1', 'work.txt'), 'utf8')).toBe('unmerged');
    expect(result.removed).toEqual([path.join(root, 'missions'), path.join(root, 'mission-process-ownership')]);
    // An empty delivery folder holds nothing worth reporting.
    expect(result.kept).toEqual([path.join(root, 'mission-workspaces')]);
    expect(logs.some((line) => line.includes('mission-workspaces') && line.includes('kept'))).toBe(true);
  });

  it('does nothing in a profile that never had Missions', async () => {
    const root = await userData();
    const logs: string[] = [];
    expect(await retireLegacyMissionData(root, (_level, message) => logs.push(message))).toEqual({ removed: [], kept: [] });
    expect(logs).toEqual([]);
  });

  it('drops the retired Mission settings keys', () => {
    const stored = { mission: { presets: [] }, missionProjects: { 'C:\\repo': {} } } as unknown as Partial<AppSettings>;
    const settings = normalizeSettings(stored) as AppSettings & { mission?: unknown; missionProjects?: unknown };
    expect('mission' in settings).toBe(false);
    expect('missionProjects' in settings).toBe(false);
  });
});
