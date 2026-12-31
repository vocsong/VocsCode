/**
 * Regression tests for canonical `cwd` writer leases and the per-repo Git mutation mutex:
 * - symlinks/junctions and Windows casing fold to one canonical checkout key;
 * - concurrent Plan/read-only leases coexist freely;
 * - a second active writer on the same `cwd` is blocked with a structured conflict unless overridden;
 * - `checkoutBranch` onto a held worktree surfaces the conflict instead of silently sharing;
 * - per-repo Git mutation mutex serializes concurrent worktree writes while leaving read-only Git queries unblocked;
 * - structured `worktree` diagnostic events (`lease.*`, `git.mutex`) are recorded cleanly.
 */
import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DiagnosticsLogger, type DiagnosticEvent } from '../src/main/diagnostics';
import { git, isMutatingGitArgs, setGitDiagnostics, withRepoGitMutex } from '../src/main/git/exec';
import { createWorktree } from '../src/main/git/worktrees';
import type { HarnessAdapter, HarnessContext } from '../src/main/harness/types';
import { SessionManager, type SessionManagerDeps } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import { canonicalCwdKey, WorktreeLeaseManager } from '../src/main/worktree-leases';
import { parseWorktreeLeaseConflict, WorktreeLeaseConflictError } from '../src/shared/worktree-leases';

// Note: mock harness registry with controllable adapters so we can hold a turn open cleanly.
interface FakeAdapterControl {
  ctx: HarnessContext;
  busy: boolean;
  startCalls: number;
  sendCalls: number;
  finishTurn: () => void;
}

const adapterControls = new Map<string, FakeAdapterControl>();

vi.mock('../src/main/harness/registry', () => ({
  createAdapter: (id: string, ctx: HarnessContext) => {
    const ctrl: FakeAdapterControl = {
      ctx,
      busy: false,
      startCalls: 0,
      sendCalls: 0,
      finishTurn: () => {
        ctrl.busy = false;
        ctx.emit({ type: 'item.upsert', item: { id: `t_${ctrl.sendCalls}`, kind: 'turn', ts: Date.now(), status: 'completed' } });
        ctx.emit({ type: 'status', status: 'idle' });
      }
    };
    adapterControls.set(ctx.sessionId, ctrl);
    return {
      id,
      get busy() {
        return ctrl.busy;
      },
      start: async () => {
        ctrl.startCalls++;
      },
      send: async () => {
        ctrl.sendCalls++;
        ctrl.busy = true;
        ctx.emit({ type: 'status', status: 'running' });
      },
      interrupt: async () => {
        ctrl.finishTurn();
      },
      setModel: async () => undefined,
      setEffort: async () => undefined,
      setPermissionMode: async () => undefined,
      dispose: async () => {
        ctrl.busy = false;
      }
    } as unknown as HarnessAdapter;
  }
}));

let tmpRoot = '';
let counter = 0;

beforeAll(async () => {
  tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-leases-'));
});

afterEach(() => {
  adapterControls.clear();
  setGitDiagnostics(null);
});

afterAll(async () => {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
});

function runGitSync(cwd: string, args: string[]): string {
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
  runGitSync(dir, ['init', '--initial-branch=main', '.']);
  await fs.writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  runGitSync(dir, ['add', 'README.md']);
  runGitSync(dir, ['commit', '-m', 'init']);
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

async function makeManager(diagnostics?: DiagnosticsLogger): Promise<{ manager: SessionManager; store: SessionStore }> {
  const dir = path.join(tmpRoot, `store-${++counter}`);
  const store = new SessionStore(dir);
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
    diagnostics
  };
  return { manager: new SessionManager(deps), store };
}

describe('WorktreeLeaseManager', () => {
  it('folds junctions/symlinks and Windows case differences to one canonical cwd key', async () => {
    const realDir = path.join(tmpRoot, `TargetDir-${++counter}`);
    await fs.mkdir(realDir, { recursive: true });
    const linkDir = path.join(tmpRoot, `link-dir-${++counter}`);
    await fs.symlink(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

    const realKey = await canonicalCwdKey(realDir);
    const linkKey = await canonicalCwdKey(linkDir);
    expect(linkKey).toBe(realKey);

    if (process.platform === 'win32') {
      const toggled = realDir.toUpperCase();
      expect(await canonicalCwdKey(toggled)).toBe(realKey);
    }

    const leases = new WorktreeLeaseManager();
    const first = await leases.acquire({ sessionId: 's_1', title: 'Primary', cwd: realDir, mode: 'write' });
    expect(first.ok).toBe(true);

    // Acquiring via the junction/symlink must conflict with the real path lease.
    const second = await leases.acquire({ sessionId: 's_2', title: 'Linked', cwd: linkDir, mode: 'write' });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.conflict.holderSessionId).toBe('s_1');
      expect(second.conflict.holderTitle).toBe('Primary');
      expect(second.conflict.mode).toBe('write');
    }
  });

  it('allows concurrent read leases and read alongside write, while gating a second writer unless overridden', async () => {
    const dir = path.join(tmpRoot, `lease-modes-${++counter}`);
    await fs.mkdir(dir, { recursive: true });
    const diagnostics = new DiagnosticsLogger(path.join(tmpRoot, `diag-${++counter}`));
    const leases = new WorktreeLeaseManager({ diagnostics });

    // Multiple read leases coexist.
    expect((await leases.acquire({ sessionId: 's_r1', title: 'Plan 1', cwd: dir, mode: 'read' })).ok).toBe(true);
    expect((await leases.acquire({ sessionId: 's_r2', title: 'Plan 2', cwd: dir, mode: 'read' })).ok).toBe(true);

    // First writer acquires cleanly alongside readers.
    expect((await leases.acquire({ sessionId: 's_w1', title: 'Writer 1', cwd: dir, mode: 'write' })).ok).toBe(true);

    // Another reader still coexists with the active writer.
    expect((await leases.acquire({ sessionId: 's_r3', title: 'Plan 3', cwd: dir, mode: 'read' })).ok).toBe(true);

    // Second writer conflicts by default.
    const blocked = await leases.acquire({ sessionId: 's_w2', title: 'Writer 2', cwd: dir, mode: 'write' });
    expect(blocked).toEqual({
      ok: false,
      conflict: {
        holderSessionId: 's_w1',
        holderTitle: 'Writer 1',
        cwd: path.resolve(dir),
        mode: 'write'
      }
    });

    // Explicit override succeeds without evicting the first writer.
    const overridden = await leases.acquire({ sessionId: 's_w2', title: 'Writer 2', cwd: dir, mode: 'write', override: true });
    expect(overridden.ok).toBe(true);
    if (overridden.ok) expect(overridden.overridden).toBe(true);
    expect((await leases.list(dir)).map((l) => l.sessionId).sort()).toEqual(['s_r1', 's_r2', 's_r3', 's_w1', 's_w2']);

    // Releasing Writer 1 leaves Writer 2 holding the write lease.
    leases.release('s_w1', 'idle');
    const thirdWriter = await leases.acquire({ sessionId: 's_w3', title: 'Writer 3', cwd: dir, mode: 'write' });
    expect(thirdWriter.ok).toBe(false);
    if (!thirdWriter.ok) expect(thirdWriter.conflict.holderSessionId).toBe('s_w2');

    leases.release('s_w2', 'idle');
    expect((await leases.acquire({ sessionId: 's_w3', title: 'Writer 3', cwd: dir, mode: 'write' })).ok).toBe(true);

    const events = await readDiagnosticEvents(diagnostics);
    expect(events.some((e) => e.subsystem === 'worktree' && e.event === 'lease.acquire')).toBe(true);
    expect(events.some((e) => e.subsystem === 'worktree' && e.event === 'lease.conflict')).toBe(true);
    expect(events.some((e) => e.subsystem === 'worktree' && e.event === 'lease.override')).toBe(true);
    expect(events.some((e) => e.subsystem === 'worktree' && e.event === 'lease.release')).toBe(true);
    await diagnostics.close();
  });

  it('round-trips structured lease conflicts across IPC error message serialization', () => {
    const conflict = {
      holderSessionId: 's_abc123',
      holderTitle: 'Fix "quoted" (alpha) bug',
      cwd: 'G:\\Vocs-Code\\repo',
      mode: 'write' as const
    };
    const err = new WorktreeLeaseConflictError(conflict);
    expect(parseWorktreeLeaseConflict(err)).toEqual(conflict);
    // Simulate Electron IPC cloning only `error.message`.
    const ipcCloned = new Error(`Error invoking remote method 'sessions:send': Error: ${err.message}`);
    expect(parseWorktreeLeaseConflict(ipcCloned)).toEqual(conflict);
  });
});

describe('SessionManager canonical cwd leases & checkoutBranch', () => {
  it('allows concurrent Plan sessions in the same cwd, blocks a second active writer, and honors explicit override', async () => {
    const projectRoot = await createRepo();
    const diagnostics = new DiagnosticsLogger(path.join(tmpRoot, `diag-sm-${++counter}`));
    const { manager } = await makeManager(diagnostics);

    const plan1 = await manager.create({ config: { harness: 'pi', projectRoot, permissionMode: 'plan', useWorktree: false }, title: 'Plan A' });
    const plan2 = await manager.create({ config: { harness: 'pi', projectRoot, permissionMode: 'plan', useWorktree: false }, title: 'Plan B' });
    const writer1 = await manager.create({ config: { harness: 'pi', projectRoot, permissionMode: 'ask', useWorktree: false }, title: 'Writer A' });
    const writer2 = await manager.create({ config: { harness: 'pi', projectRoot, permissionMode: 'ask', useWorktree: false }, title: 'Writer B' });

    // Both Plan sessions run concurrently on the same cwd.
    await manager.send(plan1.id, { text: 'Inspect files' });
    await manager.send(plan2.id, { text: 'Also inspect files' });
    expect(adapterControls.get(plan1.id)?.sendCalls).toBe(1);
    expect(adapterControls.get(plan2.id)?.sendCalls).toBe(1);

    // Writer A acquires the write lease alongside Plan sessions.
    await manager.send(writer1.id, { text: 'Edit file' });
    expect(adapterControls.get(writer1.id)?.sendCalls).toBe(1);

    // Writer B is blocked before recording a user item or starting its adapter.
    await expect(manager.send(writer2.id, { text: 'Conflicting edit' })).rejects.toThrow(WorktreeLeaseConflictError);
    expect(adapterControls.has(writer2.id)).toBe(false);
    expect(await manager.transcript(writer2.id)).toHaveLength(0);

    // Explicit override allows Writer B to proceed.
    await manager.send(writer2.id, { text: 'Overridden edit', overrideWriterLease: true });
    expect(adapterControls.get(writer2.id)?.sendCalls).toBe(1);

    // Completing both turns releases their leases.
    adapterControls.get(writer1.id)!.finishTurn();
    adapterControls.get(writer2.id)!.finishTurn();
    adapterControls.get(plan1.id)!.finishTurn();
    adapterControls.get(plan2.id)!.finishTurn();
    expect(await manager.listLeases(projectRoot)).toEqual([]);

    await diagnostics.close();
  });

  it('surfaces lease conflict when checkoutBranch resolves to an existing worktree held by another active writer', async () => {
    const projectRoot = await createRepo();
    const { manager } = await makeManager();

    const holder = await manager.create({ config: { harness: 'pi', projectRoot, permissionMode: 'ask', useWorktree: true }, title: 'Feature Holder' });
    expect(holder.worktreeBranch).toBeTruthy();

    // Start an active turn in the worktree so the holder owns a write lease.
    await manager.send(holder.id, { text: 'Working on branch' });

    // Creating a second write-mode session on the same checkoutBranch fails with a structured conflict.
    await expect(
      manager.create({
        config: { harness: 'pi', projectRoot, permissionMode: 'ask', useWorktree: false },
        title: 'Duplicate Writer',
        checkoutBranch: holder.worktreeBranch
      })
    ).rejects.toThrow(WorktreeLeaseConflictError);

    // A Plan (read-only) session on the same branch worktree is allowed.
    const reviewer = await manager.create({
      config: { harness: 'pi', projectRoot, permissionMode: 'plan', useWorktree: false },
      title: 'Branch Reviewer',
      checkoutBranch: holder.worktreeBranch
    });
    expect(reviewer.cwd).toBe(holder.cwd);

    // With explicit override, a write-mode session on the held worktree succeeds.
    const overridden = await manager.create({
      config: { harness: 'pi', projectRoot, permissionMode: 'ask', useWorktree: false },
      title: 'Overridden Writer',
      checkoutBranch: holder.worktreeBranch,
      overrideWriterLease: true
    });
    expect(overridden.cwd).toBe(holder.cwd);

    adapterControls.get(holder.id)!.finishTurn();
  });
});

describe('Per-repo Git mutation mutex', () => {
  it('classifies mutating vs read-only Git commands accurately', () => {
    expect(isMutatingGitArgs(['worktree', 'add', '-b', 'feat/a', 'dir']).mutating).toBe(true);
    expect(isMutatingGitArgs(['worktree', 'remove', '--force', 'dir']).mutating).toBe(true);
    expect(isMutatingGitArgs(['worktree', 'prune']).mutating).toBe(true);
    expect(isMutatingGitArgs(['branch', '-D', 'feat/a']).mutating).toBe(true);
    expect(isMutatingGitArgs(['commit', '-m', 'msg']).mutating).toBe(true);
    expect(isMutatingGitArgs(['checkout', 'main']).mutating).toBe(true);

    expect(isMutatingGitArgs(['worktree', 'list', '--porcelain']).mutating).toBe(false);
    expect(isMutatingGitArgs(['status', '--porcelain=v1']).mutating).toBe(false);
    expect(isMutatingGitArgs(['rev-parse', '--show-toplevel']).mutating).toBe(false);
    expect(isMutatingGitArgs(['branch', '--list', '--no-color']).mutating).toBe(false);
    expect(isMutatingGitArgs(['diff', 'HEAD']).mutating).toBe(false);
    expect(isMutatingGitArgs(['log', '--oneline', '-n', '5']).mutating).toBe(false);
  });

  it('serializes concurrent worktree additions in the same repo without races and leaves read-only queries unblocked', async () => {
    const repo = await createRepo();
    const diagnostics = new DiagnosticsLogger(path.join(tmpRoot, `diag-git-${++counter}`));
    setGitDiagnostics(diagnostics);

    // Fire 4 concurrent createWorktree calls with the exact same slug — the per-repo mutex
    // guarantees unique branch/directory allocation without `.git/index.lock` or name races.
    const created = await Promise.all([
      createWorktree(repo, 'parallel-task'),
      createWorktree(repo, 'parallel-task'),
      createWorktree(repo, 'parallel-task'),
      createWorktree(repo, 'parallel-task')
    ]);
    const uniquePaths = new Set(created.map((wt) => wt.path));
    const uniqueBranches = new Set(created.map((wt) => wt.branch));
    expect(uniquePaths.size).toBe(4);
    expect(uniqueBranches.size).toBe(4);

    // Verify read-only Git queries run unblocked while a mutating lock is held on the repo,
    // and that re-entrant calls inside the held scope do not deadlock.
    let releaseLock!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    let lockEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      lockEntered = resolve;
    });

    const holder = withRepoGitMutex(repo, 'test.hold', async () => {
      lockEntered();
      // Re-entrant call in the same async chain must not deadlock.
      await withRepoGitMutex(created[0]!.path, 'test.reentrant', async () => 'ok');
      await hold;
    });
    await entered;

    // A second mutation from a linked worktree of the same repo queues behind the first.
    let secondRan = false;
    const queued = withRepoGitMutex(created[1]!.path, 'test.queued', async () => {
      secondRan = true;
    });

    // Meanwhile, a read-only `git status` completes immediately without waiting for `hold`.
    const readResult = await git(created[0]!.path, ['status', '--porcelain=v1']);
    expect(readResult.code).toBe(0);
    expect(secondRan).toBe(false);

    releaseLock();
    await Promise.all([holder, queued]);
    expect(secondRan).toBe(true);

    const events = await readDiagnosticEvents(diagnostics);
    const mutexEvents = events.filter((e) => e.subsystem === 'worktree' && e.event === 'git.mutex');
    expect(mutexEvents.length).toBeGreaterThanOrEqual(4);
    expect(mutexEvents.some((e) => e.meta?.operation === 'test.queued' && typeof e.meta?.waitMs === 'number')).toBe(true);
    await diagnostics.close();
  });
});
