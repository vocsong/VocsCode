/**
 * Regression tests for unified worktree lifecycle, per-session temp isolation, failed-create
 * rollback, clean orphan pruning, dirty/unmerged Leftovers preservation, and 30-day restore points.
 */
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DiagnosticsLogger, type DiagnosticEvent } from '../src/main/diagnostics';
import { createWorktree } from '../src/main/git/worktrees';
import type { HarnessAdapter, HarnessContext } from '../src/main/harness/types';
import { restoreBranch } from '../src/main/bots/worktrees';
import { cleanSessionTempDir, ensureSessionTempDir, sessionTempDir, withSessionEnv } from '../src/main/session-env';
import { SessionManager, type SessionManagerDeps } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { runGracefulShutdown } from '../src/main/shutdown';
import { SessionStore } from '../src/main/store';
import { forceDropWorktree, WorktreeLifecycleManager } from '../src/main/worktree-lifecycle';
import type { BotRestorePoint } from '../src/shared/bots';

const capturedContexts = new Map<string, HarnessContext>();

vi.mock('../src/main/harness/registry', () => ({
  createAdapter: (id: string, ctx: HarnessContext) => {
    capturedContexts.set(ctx.sessionId, ctx);
    return {
      id,
      get busy() {
        return false;
      },
      start: async () => undefined,
      send: async () => undefined,
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setEffort: async () => undefined,
      setPermissionMode: async () => undefined,
      dispose: async () => undefined
    } as unknown as HarnessAdapter;
  }
}));

let tmpRoot = '';
let counter = 0;

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-lifecycle-'));
});

afterEach(() => {
  capturedContexts.clear();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
});

const exists = (target: string): Promise<boolean> => fs.lstat(target).then(() => true, () => false);

function runGit(cwd: string, args: string[]): string {
  const r = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid'
    }
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

async function createRepo(): Promise<string> {
  const dir = path.join(tmpRoot, `repo-${++counter}`);
  await fs.mkdir(dir, { recursive: true });
  runGit(dir, ['init', '--initial-branch=main', '.']);
  await fs.writeFile(path.join(dir, 'app.txt'), 'v1\n', 'utf8');
  runGit(dir, ['add', 'app.txt']);
  runGit(dir, ['commit', '-m', 'init']);
  return dir;
}

async function readDiagnosticEvents(logger: DiagnosticsLogger): Promise<DiagnosticEvent[]> {
  await logger.flush();
  const raw = await fs.readFile(logger.file, 'utf8').catch(() => '');
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as DiagnosticEvent);
}

async function makeManager(overrides: Partial<SessionManagerDeps> = {}): Promise<{ manager: SessionManager; store: SessionStore; userData: string }> {
  const userData = path.join(tmpRoot, `store-${++counter}`);
  const store = new SessionStore(userData);
  await store.load();
  const settings = { ...defaultSettings(), providers: [] };
  const deps: SessionManagerDeps = {
    store,
    settings: { get: () => settings, update: vi.fn(async () => settings) } as never,
    runtime: {} as never,
    analytics: {
      touchSession: vi.fn(),
      recordToolCall: vi.fn(),
      recordUsage: vi.fn(),
      recordTurn: vi.fn(),
      recordUserMessage: vi.fn(),
      recordUserInputs: vi.fn(),
      flush: vi.fn(async () => undefined)
    } as never,
    getSecret: async () => undefined,
    pushEvent: vi.fn(),
    pushSessions: vi.fn(),
    notify: vi.fn(),
    log: vi.fn(),
    ...overrides
  };
  return { manager: new SessionManager(deps), store, userData };
}

describe('failed session creation worktree rollback', () => {
  it('rolls back newly created worktree and branch when store.upsert fails and logs diagnostics', async () => {
    const repo = await createRepo();
    const diagnostics = new DiagnosticsLogger(path.join(tmpRoot, `diag-rb-${++counter}`));
    const { manager, store } = await makeManager({ diagnostics });

    vi.spyOn(store, 'upsert').mockRejectedValueOnce(new Error('disk full'));

    await expect(
      manager.create({
        config: { harness: 'pi', projectRoot: repo, permissionMode: 'ask', useWorktree: true },
        title: 'rollback target'
      })
    ).rejects.toThrow('disk full');

    const wtPath = path.join(repo, '.vocs-code', 'worktrees', 'rollback-target');
    expect(await exists(wtPath)).toBe(false);
    expect(runGit(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split(/\r?\n/)).toEqual(['main']);

    const events = await readDiagnosticEvents(diagnostics);
    expect(events.some((e) => e.subsystem === 'worktree' && e.event === 'worktree.rollback' && e.ok === true)).toBe(true);
    await diagnostics.close();
  });
});

describe('per-session temp/runtime isolation & junction-safe cleanup', () => {
  it('provisions isolated temp directories per session, injects TMPDIR/TEMP/TMP, and cleans up without following junctions', async () => {
    const repo = await createRepo();
    const { manager, store } = await makeManager();

    const s1 = await manager.create({ config: { harness: 'pi', projectRoot: repo, permissionMode: 'ask', useWorktree: true }, title: 'Temp 1' });
    const s2 = await manager.create({ config: { harness: 'pi', projectRoot: repo, permissionMode: 'ask', useWorktree: true }, title: 'Temp 2' });

    await manager.send(s1.id, { text: 'Start 1' });
    await manager.send(s2.id, { text: 'Start 2' });

    const ctx1 = capturedContexts.get(s1.id)!;
    const ctx2 = capturedContexts.get(s2.id)!;
    expect(ctx1.tempDir).toBe(sessionTempDir(store.sessionDir(s1.id)));
    expect(ctx2.tempDir).toBe(sessionTempDir(store.sessionDir(s2.id)));
    expect(ctx1.tempDir).not.toBe(ctx2.tempDir);
    expect(await exists(ctx1.tempDir!)).toBe(true);
    expect(await exists(ctx2.tempDir!)).toBe(true);

    const env1 = withSessionEnv({ PATH: 'x', tmp: 'old' }, s1.id, ctx1.tempDir);
    expect(env1.TMPDIR).toBe(ctx1.tempDir);
    expect(env1.TEMP).toBe(ctx1.tempDir);
    expect(env1.TMP).toBe(ctx1.tempDir);
    expect(env1.VOCS_CODE_SESSION_TMPDIR).toBe(ctx1.tempDir);
    expect(env1.VOCS_CODE_SESSION_ID).toBe(s1.id);

    // Place a junction/symlink inside s1's temp dir pointing to a precious external folder.
    const outsideTarget = path.join(tmpRoot, `precious-${++counter}`);
    await fs.mkdir(outsideTarget, { recursive: true });
    await fs.writeFile(path.join(outsideTarget, 'keep.txt'), 'must survive\n', 'utf8');
    await fs.symlink(outsideTarget, path.join(ctx1.tempDir!, 'linked-dir'), process.platform === 'win32' ? 'junction' : 'dir');
    await fs.writeFile(path.join(ctx1.tempDir!, 'scratch.tmp'), 'ephemeral\n', 'utf8');

    // Stopping s1 cleans its temp dir without touching the junction target.
    await manager.stop(s1.id);
    await vi.waitFor(async () => expect(await exists(ctx1.tempDir!)).toBe(false));
    expect(await fs.readFile(path.join(outsideTarget, 'keep.txt'), 'utf8')).toBe('must survive\n');

    // Deleting s2 cleans its temp dir cleanly too.
    await manager.delete(s2.id, false);
    expect(await exists(ctx2.tempDir!)).toBe(false);
  });

  it('replaces a rogue symlink at <sessionDir>/tmp instead of following it', async () => {
    const sessionDir = path.join(tmpRoot, `rogue-session-${++counter}`);
    const outside = path.join(tmpRoot, `outside-${++counter}`);
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.mkdir(outside, { recursive: true });
    await fs.writeFile(path.join(outside, 'safe.txt'), 'ok', 'utf8');
    await fs.symlink(outside, path.join(sessionDir, 'tmp'), process.platform === 'win32' ? 'junction' : 'dir');

    const dir = await ensureSessionTempDir(sessionDir);
    expect((await fs.lstat(dir)).isSymbolicLink()).toBe(false);
    expect(await cleanSessionTempDir(sessionDir)).toBe(true);
    expect(await fs.readFile(path.join(outside, 'safe.txt'), 'utf8')).toBe('ok');
  });
});

describe('WorktreeLifecycleManager orphan janitor & 30-day restore points', () => {
  it('prunes clean merged orphans past grace window while keeping recent, owned, dirty, unmerged, and unmanaged worktrees', async () => {
    const repo = await createRepo();
    const sessionsRoot = path.join(tmpRoot, `sessions-janitor-${++counter}`);
    await fs.mkdir(sessionsRoot, { recursive: true });
    const diagnostics = new DiagnosticsLogger(path.join(tmpRoot, `diag-janitor-${++counter}`));

    // 1. Clean merged orphan (no unique commits) — eligible once grace window passes.
    const cleanOrphan = await createWorktree(repo, 'clean-orphan');
    // 2. Dirty orphan (uncommitted file) — must NEVER be auto-deleted.
    const dirtyOrphan = await createWorktree(repo, 'dirty-orphan');
    await fs.writeFile(path.join(dirtyOrphan.path, 'wip.txt'), 'unsaved work\n', 'utf8');
    // 3. Unmerged orphan (unique commit ahead of main) — must NEVER be auto-deleted.
    const unmergedOrphan = await createWorktree(repo, 'unmerged-orphan');
    await fs.writeFile(path.join(unmergedOrphan.path, 'feature.txt'), 'unique commit\n', 'utf8');
    runGit(unmergedOrphan.path, ['add', 'feature.txt']);
    runGit(unmergedOrphan.path, ['commit', '-m', 'unmerged work']);
    // 4. Owned by an active session — must NEVER be auto-deleted.
    const sessionOwned = await createWorktree(repo, 'session-owned');
    // 5. Owned by an active bot job — must NEVER be auto-deleted.
    const botOwned = await createWorktree(repo, 'bot-owned');
    // 6. Unmanaged worktree outside `.vocs-code/worktrees/` — must NEVER be auto-deleted.
    const externalWt = path.join(tmpRoot, `external-wt-${++counter}`);
    runGit(repo, ['worktree', 'add', '-b', 'user/manual', externalWt]);

    // Stale temp dir for an archived/deleted session.
    const staleTemp = await ensureSessionTempDir(path.join(sessionsRoot, 's_deleted'));
    await fs.writeFile(path.join(staleTemp, 'old.tmp'), 'stale', 'utf8');

    const nowMs = Date.now();
    // First pass: within the 24h grace window -> even cleanOrphan is kept (`recent`).
    const freshJanitor = new WorktreeLifecycleManager({
      sessionsRoot,
      projectRoots: () => [repo],
      listSessions: () => [
        { id: 's_live', cwd: sessionOwned.path, worktreeBranch: sessionOwned.branch, status: 'idle' }
      ],
      botInUse: async () => ({ folders: [botOwned.path], branches: [botOwned.branch] }),
      graceMs: 24 * 60 * 60 * 1000,
      now: () => nowMs,
      diagnostics
    });
    const earlySweep = await freshJanitor.runSweep();
    expect(earlySweep.pruned).toHaveLength(0);
    expect(earlySweep.kept.find((d) => d.path === cleanOrphan.path)?.reason).toBe('recent');
    expect(await exists(cleanOrphan.path)).toBe(true);
    expect(earlySweep.cleanedTempDirs).toBe(1);
    expect(await exists(staleTemp)).toBe(false);

    // Second pass: advance clock 25 hours past the 24h grace window.
    const agedJanitor = new WorktreeLifecycleManager({
      sessionsRoot,
      projectRoots: () => [repo],
      listSessions: () => [
        { id: 's_live', cwd: sessionOwned.path, worktreeBranch: sessionOwned.branch, status: 'idle' }
      ],
      botInUse: async () => ({ folders: [botOwned.path], branches: [botOwned.branch] }),
      graceMs: 24 * 60 * 60 * 1000,
      now: () => nowMs + 25 * 60 * 60 * 1000,
      diagnostics
    });
    const sweep = await agedJanitor.runSweep();

    // Only the clean merged orphan was pruned (folder AND branch).
    expect(sweep.pruned.map((d) => d.path)).toEqual([cleanOrphan.path]);
    expect(await exists(cleanOrphan.path)).toBe(false);
    const branches = runGit(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split(/\r?\n/);
    expect(branches).not.toContain(cleanOrphan.branch);

    // Dirty, unmerged, session-owned, bot-owned, and unmanaged worktrees all survive untouched!
    expect(sweep.kept.find((d) => d.path === dirtyOrphan.path)?.reason).toBe('dirty');
    expect(sweep.kept.find((d) => d.path === unmergedOrphan.path)?.reason).toBe('unmerged');
    expect(sweep.kept.find((d) => d.path === sessionOwned.path)?.reason).toBe('in_use');
    expect(sweep.kept.find((d) => d.path === botOwned.path)?.reason).toBe('in_use');
    expect(sweep.kept.find((d) => d.path === externalWt)?.reason).toBe('unmanaged');

    expect(await exists(dirtyOrphan.path)).toBe(true);
    expect(await exists(unmergedOrphan.path)).toBe(true);
    expect(await exists(sessionOwned.path)).toBe(true);
    expect(await exists(botOwned.path)).toBe(true);
    expect(await exists(externalWt)).toBe(true);

    const events = await readDiagnosticEvents(diagnostics);
    expect(events.some((e) => e.subsystem === 'worktree' && e.event === 'worktree.orphan_pruned')).toBe(true);
    expect(events.some((e) => e.subsystem === 'worktree' && e.event === 'worktree.orphan_kept' && e.meta?.reason === 'dirty')).toBe(true);
    expect(events.some((e) => e.subsystem === 'worktree' && e.event === 'worktree.orphan_kept' && e.meta?.reason === 'unmerged')).toBe(true);
    await agedJanitor.close();
    await diagnostics.close();
  });

  it('sweeps a repository once from its linked worktrees, and keeps everything that is not a clean merged orphan', async () => {
    const repo = await createRepo();
    const make = async (name: string) => ({ name, ...(await createWorktree(repo, name)) });
    const orphan = await make('orphan');
    const dirty = await make('dirty');
    await fs.writeFile(path.join(dirty.path, 'wip.txt'), 'unsaved\n', 'utf8');
    const unmerged = await make('unmerged');
    await fs.writeFile(path.join(unmerged.path, 'feature.txt'), 'unique\n', 'utf8');
    runGit(unmerged.path, ['add', 'feature.txt']);
    runGit(unmerged.path, ['commit', '-m', 'unmerged work']);
    const owned = await make('owned');
    const ownedBelow = await make('owned-below');
    const below = path.join(ownedBelow.path, 'sub');
    await fs.mkdir(below);
    const leased = await make('leased');
    const bot = await make('bot');
    const claimed = await make('claimed');
    const recent = await make('recent');
    const all = [orphan, dirty, unmerged, owned, ownedBelow, leased, bot, claimed, recent];

    const now = Date.now() + 25 * 60 * 60 * 1000;
    // Used an hour before the sweep.
    const admin = runGit(recent.path, ['rev-parse', '--path-format=absolute', '--git-dir']);
    await fs.utimes(path.join(admin, 'HEAD'), new Date(now - 3_600_000), new Date(now - 3_600_000));
    let collected = 0;
    const diagnostics = new DiagnosticsLogger(path.join(tmpRoot, `diag-linked-${++counter}`));
    const janitor = new WorktreeLifecycleManager({
      sessionsRoot: path.join(tmpRoot, `sessions-linked-${++counter}`),
      // Only linked worktrees are handed in, never the main checkout.
      projectRoots: () => [dirty.path, unmerged.path],
      listSessions: () => [
        ...all.map(({ name, path: cwd }) => ({ id: `old-${name}`, cwd, archived: true, status: 'idle' as const })),
        { id: 's_owned', cwd: owned.path, status: 'idle' as const },
        { id: 's_below', cwd: below, status: 'idle' as const }
      ],
      leasedFolders: () => [leased.path],
      // `claimed` gets its owner during the sweep: only the check right before a removal can see it.
      botInUse: async () => ({ folders: collected++ ? [bot.path, claimed.path] : [bot.path], branches: [] }),
      now: () => now,
      diagnostics
    });
    const sweep = await janitor.runSweep();

    expect(sweep.pruned.map((d) => path.basename(d.path))).toEqual(['orphan']);
    expect(Object.fromEntries(sweep.kept.map((d) => [path.basename(d.path), d.reason]))).toEqual({
      dirty: 'dirty', unmerged: 'unmerged', owned: 'in_use', 'owned-below': 'in_use', leased: 'in_use', bot: 'in_use', claimed: 'in_use', recent: 'recent'
    });
    for (const { name, path: folder } of all) expect(await exists(folder), name).toBe(name !== 'orphan');
    // Once for the sweep, then once before each removal: the orphan and the claimed one.
    expect(collected).toBe(3);
    const swept = (await readDiagnosticEvents(diagnostics)).find((e) => e.event === 'worktree.janitor_sweep');
    expect(swept?.meta).toMatchObject({ repos: 1, pruned: 1, kept: 8 });
    await janitor.close();
    await diagnostics.close();
  });

  it('saves a 30-day Git restore point when force-dropping a dirty worktree and can restore its files', async () => {
    const repo = await createRepo();
    const recorded: BotRestorePoint[] = [];
    const diagnostics = new DiagnosticsLogger(path.join(tmpRoot, `diag-rp-${++counter}`));
    const wt = await createWorktree(repo, 'dirty-drop');
    await fs.writeFile(path.join(wt.path, 'uncommitted.txt'), 'important draft\n', 'utf8');

    const result = await forceDropWorktree({
      projectRoot: repo,
      wtPath: wt.path,
      branch: wt.branch,
      label: 'Dirty session',
      sessionId: 's_dirty',
      recordRestorePoint: async (point) => {
        recorded.push(point);
      },
      diagnostics
    });

    expect(await exists(wt.path)).toBe(false);
    expect(result.restorePoint).toBeDefined();
    expect(recorded).toHaveLength(1);
    const point = recorded[0]!;
    expect(point.uncommitted).toBe(true);
    expect(point.ref.startsWith('refs/vocs-code/restore/')).toBe(true);
    expect(point.expiresAt - point.at).toBe(30 * 24 * 60 * 60 * 1000);

    // Restoring the restore point brings back the uncommitted file on a branch.
    const restoredBranch = await restoreBranch(point);
    const restoredContent = runGit(repo, ['show', `${restoredBranch}:uncommitted.txt`]);
    expect(restoredContent).toBe('important draft');

    const events = await readDiagnosticEvents(diagnostics);
    expect(events.some((e) => e.subsystem === 'worktree' && e.event === 'worktree.restore_point_saved')).toBe(true);
    await diagnostics.close();
  });

  it('saves a 30-day restore point when SessionManager force-archives a dirty worktree', async () => {
    const repo = await createRepo();
    const recorded: BotRestorePoint[] = [];
    const { manager } = await makeManager({
      recordRestorePoint: async (point) => {
        recorded.push(point);
      }
    });
    const session = await manager.create({
      config: { harness: 'pi', projectRoot: repo, permissionMode: 'ask', useWorktree: true },
      title: 'Dirty archive'
    });
    await fs.writeFile(path.join(session.cwd, 'draft.txt'), 'kept in restore point\n', 'utf8');

    // Non-force archive still throws WorktreeDirtyError so the UI prompts first.
    await expect(manager.setArchived(session.id, true, true, false)).rejects.toThrow(/modified or untracked files/);
    expect(recorded).toHaveLength(0);

    // Force archive saves the 30-day restore point before removing the worktree.
    await manager.setArchived(session.id, true, true, true);
    expect(await exists(session.cwd)).toBe(false);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.uncommitted).toBe(true);
  });

  it('closes worktreeLifecycle during graceful shutdown', async () => {
    const closeLifecycle = vi.fn(async () => undefined);
    const res = await runGracefulShutdown({
      localControl: { shutdown: vi.fn() },
      keepAwake: { quit: vi.fn() },
      analytics: { flush: vi.fn(async () => undefined) },
      graphScheduler: { close: vi.fn() },
      graphify: { cancel: vi.fn() },
      memoryStore: { close: vi.fn() },
      knowledgeUsage: { close: vi.fn() },
      registry: { shutdown: vi.fn(async () => undefined) },
      sharedGitnexus: { stop: vi.fn() },
      processes: { close: vi.fn() },
      worktreeLifecycle: { close: closeLifecycle },
      log: vi.fn()
    });
    expect(res.timedOut).toBe(false);
    expect(closeLifecycle).toHaveBeenCalledOnce();
  });
});
