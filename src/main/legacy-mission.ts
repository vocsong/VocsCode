/** Startup retirement of Mission coordination data and worktrees whose commits are safely stored elsewhere. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { failure, gitBin } from './git/exec';
import { runCapture, type CaptureResult } from './runtime';
import { errorMessage } from './util/async';
import { writeJson } from './util/fs';
import { samePath } from './util/paths';

const REMOVED = ['missions', 'mission-process-ownership', 'assignments'];
const KEPT = ['mission-workspaces', 'mission-delivery'];
const LOCAL_REF = 'refs/heads/';
const MISSION_REF = `${LOCAL_REF}mission/`;
const COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
// Copied from the retired Mission record format; SessionStore puts all session directories here.
const RECORD_FILE = 'mission.json';

type Log = (level: 'info' | 'warn', message: string) => void;
interface BaseHint { ref: string; cwd: string; bases: string[] }
interface Worktree { cwd: string; ref?: string; head?: string; blocked: boolean }

export interface LegacyMissionCleanup {
  removed: string[];
  kept: string[];
}

export async function retireLegacyMissionData(
  userData: string,
  log: Log = () => undefined,
  projects: readonly (string | undefined)[] = [],
): Promise<LegacyMissionCleanup> {
  const result: LegacyMissionCleanup = { removed: [], kept: [] };
  let hadError = false;
  const reportError = (where: string, message: string) => {
    hadError = true;
    log('warn', `could not retire Mission data (${where}): ${message}`);
  };
  const attempt = async (where: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (e) {
      reportError(where, errorMessage(e));
    }
  };
  const marker = path.join(userData, 'legacy-mission-v2.done');
  let done = false;
  await attempt(marker, async () => { done = Boolean(await missingOk(fs.lstat(marker))); });
  if (done || hadError) return result;

  const hints: BaseHint[] = [];
  const roots = new Set(projects.filter((p): p is string => typeof p === 'string' && path.isAbsolute(p)));
  const remove = async (file: string, recursive: boolean) => attempt(file, async () => {
    if (await missingOk(fs.lstat(file))) {
      await fs.rm(file, { recursive, force: true });
      result.removed.push(file);
    }
  });

  for (const name of REMOVED) await remove(path.join(userData, name), true);
  for (const name of KEPT) {
    const dir = path.join(userData, name);
    await attempt(dir, async () => {
      // Do not follow a legacy workspace directory which is itself a link.
      const stat = await missingOk(fs.lstat(dir));
      if (stat?.isSymbolicLink() || (stat?.isDirectory() && (await fs.readdir(dir)).length)) result.kept.push(dir);
    });
  }

  const sessions = path.join(userData, 'sessions');
  await attempt(sessions, async () => {
    const stat = await missingOk(fs.lstat(sessions));
    if (!stat) return;
    if (!stat.isDirectory()) throw new Error('the session store is not a real directory');
    for (const dir of await fs.readdir(sessions, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      const file = path.join(sessions, dir.name, RECORD_FILE);
      await attempt(file, async () => {
        const stat = await missingOk(fs.lstat(file));
        if (!stat?.isFile()) return;
        const record: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
        readBaseHints(record, roots, hints);
      });
      await remove(file, false);
    }
  });

  const seen: string[] = [];
  for (const project of roots) {
    await attempt(project, async () => {
      // Missing projects and non-Git project folders are normal, not cleanup failures.
      if (!await missingOk(fs.stat(project))) return;
      const probe = await runGit(project, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (probe.code === 128 && /not a git repository/i.test(probe.stderr)) return;
      const common = await fs.realpath(output(probe).trim());
      if (seen.some((dir) => samePath(dir, common))) return;
      seen.push(common);
      const worktrees = await listWorktrees(project);
      const [primary, ...linked] = worktrees;
      // The first entry is the primary checkout (or the bare repo), not a removable worktree.
      if (!primary) throw new Error('Git did not report a primary checkout or bare repository');
      if (primary.ref?.startsWith(MISSION_REF)) result.kept.push(`${primary.cwd} (${primary.ref.slice(LOCAL_REF.length)}: primary checkout)`);
      // The primary branch is the only implicit base. Never infer a merge from an arbitrary sibling or remote-tracking ref.
      const base = primary.ref?.startsWith(LOCAL_REF) && !primary.ref.startsWith(MISSION_REF) ? primary.ref : undefined;
      // Execute from the primary checkout; the configured project folder may itself be removed.
      await attempt(primary.cwd, () => reportBranchesWithoutWorktrees(primary.cwd, worktrees, base, result));
      for (const wt of linked) {
        if (!wt.ref?.startsWith(MISSION_REF)) continue;
        const ref = wt.ref;
        const label = `${wt.cwd} (${ref.slice(LOCAL_REF.length)})`;
        const bases = hints.filter((h) => h.ref === ref && samePath(h.cwd, wt.cwd)).flatMap((h) => h.bases);
        try {
          const reason = await retireWorktree(primary.cwd, common, { ...wt, ref }, [...new Set(base ? [...bases, base] : bases)], result);
          if (reason) result.kept.push(`${label}: ${reason}`);
        } catch (e) {
          const message = errorMessage(e);
          result.kept.push(`${label}: ${message}`);
          reportError(label, message);
        }
      }
    });
  }

  if (result.removed.length) log('info', `removed retired Mission data: ${result.removed.join(', ')}`);
  if (result.kept.length) log('warn', `retired Mission worktrees, branches or delivery checkouts kept: ${result.kept.join(', ')}`);
  if (!hadError) await attempt(marker, () => writeJson(marker, { completedAt: new Date().toISOString(), kept: result.kept }));
  return result;
}

function readBaseHints(value: unknown, roots: Set<string>, hints: BaseHint[]): void {
  if (!value || typeof value !== 'object' || !('v' in value) || value.v !== 1) return;
  if ('projectRoot' in value && typeof value.projectRoot === 'string' && path.isAbsolute(value.projectRoot)) roots.add(value.projectRoot);
  const localRef = (branch: unknown) => typeof branch === 'string' && /^[\w./-]+$/.test(branch) ? `${LOCAL_REF}${branch}` : undefined;
  const baseBranch = localRef('baseBranch' in value ? value.baseBranch : undefined);
  const base = baseBranch ? [baseBranch] : [];
  const lead = localRef('leadBranch' in value ? value.leadBranch : undefined);
  if (lead && 'leadWorktree' in value && typeof value.leadWorktree === 'string' && path.isAbsolute(value.leadWorktree)) {
    hints.push({ ref: lead, cwd: value.leadWorktree, bases: base });
  }
  if ('builders' in value && Array.isArray(value.builders)) {
    for (const builder of value.builders as unknown[]) {
      if (!builder || typeof builder !== 'object' || !('worktree' in builder)) continue;
      const wt = builder.worktree;
      if (wt && typeof wt === 'object' && 'path' in wt && typeof wt.path === 'string' && path.isAbsolute(wt.path) &&
          'branch' in wt && typeof wt.branch === 'string') {
        hints.push({ ref: `${LOCAL_REF}${wt.branch}`, cwd: wt.path, bases: lead ? [lead, ...base] : base });
      }
    }
  }
}

async function missingOk<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return undefined;
  }
}

function runGit(cwd: string, args: string[]): Promise<CaptureResult> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return runCapture(gitBin(), ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', ...args], {
    cwd, timeoutMs: 20_000,
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' },
  });
}

function output(result: CaptureResult): string {
  if (result.code !== 0 || result.truncated || result.stdout.includes('\uFFFD')) throw new Error(failure(result));
  return result.stdout;
}

async function listWorktrees(project: string): Promise<Worktree[]> {
  const text = output(await runGit(project, ['worktree', 'list', '--porcelain', '-z']));
  if (!text.endsWith('\0\0')) throw new Error('incomplete Git worktree list');
  return text.slice(0, -2).split('\0\0').map((record) => {
    const [location, ...fields] = record.split('\0');
    const cwd = location?.startsWith('worktree ') ? location.slice(9) : '';
    if (!path.isAbsolute(cwd)) throw new Error('invalid path in Git worktree list');
    return {
      cwd: path.normalize(cwd),
      ref: fields.find((f) => f.startsWith('branch '))?.slice(7),
      head: fields.find((f) => f.startsWith('HEAD '))?.slice(5),
      blocked: fields.some((f) => /^(?:locked|prunable)(?: |$)/.test(f)),
    };
  });
}

async function isAncestor(cwd: string, head: string, ref: string): Promise<boolean> {
  // Resolve an exact ref first: an absent base/upstream is not proof of either merge or push.
  const target = await runGit(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  if (target.code === 1 && !target.stderr && !target.truncated) return false;
  const tip = output(target).trim();
  if (!COMMIT_ID.test(tip)) throw new Error('invalid base or upstream commit');
  const ancestry = await runGit(cwd, ['merge-base', '--is-ancestor', head, tip]);
  if (ancestry.code === 1 && !ancestry.stderr) return false;
  output(ancestry);
  return true;
}

async function mergedInto(cwd: string, head: string, ref: string, bases: string[]): Promise<boolean> {
  for (const base of bases) {
    if (base !== ref && await isAncestor(cwd, head, base)) return true;
  }
  return false;
}

async function missionRefs(cwd: string, pattern: string) {
  const text = output(await runGit(cwd, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(upstream)', '--', pattern]));
  return text.split(/\r?\n/).filter(Boolean).map((entry) => {
    const [ref, head, upstream] = entry.split('\0');
    if (!ref?.startsWith(MISSION_REF) || !head || !COMMIT_ID.test(head)) throw new Error('invalid Mission branch entry');
    return { ref, head, upstream };
  });
}

async function isPushed(cwd: string, head: string, upstream: string | undefined): Promise<boolean> {
  return upstream?.startsWith('refs/remotes/') === true && await isAncestor(cwd, head, upstream);
}

async function reportBranchesWithoutWorktrees(project: string, worktrees: Worktree[], base: string | undefined, result: LegacyMissionCleanup): Promise<void> {
  const checkedOut = new Set(worktrees.map((wt) => wt.ref));
  for (const { ref, head, upstream } of await missionRefs(project, MISSION_REF)) {
    if (checkedOut.has(ref) || (base && await isAncestor(project, head, base))) continue;
    if (!await isPushed(project, head, upstream)) {
      result.kept.push(`${ref.slice(LOCAL_REF.length)}: no worktree and unpushed commits; branch kept`);
    }
  }
}

/** Return an expected reason to keep the checkout; throw only if cleanup could not be completed. */
async function retireWorktree(project: string, common: string, wt: Worktree & { ref: string }, bases: string[], result: LegacyMissionCleanup): Promise<string | void> {
  const { cwd, ref, head } = wt;
  if (wt.blocked) return 'locked or prunable checkout';
  if (!head || !COMMIT_ID.test(head)) throw new Error('unverifiable checkout');
  if (!(await fs.lstat(cwd)).isDirectory() || !samePath(await fs.realpath(cwd), cwd) || !(await fs.lstat(path.join(cwd, '.git'))).isFile()) {
    throw new Error('not a real linked checkout');
  }
  const layout = output(await runGit(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir'])).trimEnd().split(/\r?\n/);
  const [top, shared, admin] = layout;
  if (!top || !shared || !admin || layout.length !== 3 || !samePath(top, cwd) || !samePath(await fs.realpath(shared), common)) {
    throw new Error('the checkout is not part of this repository');
  }
  const backlink = (await fs.readFile(path.join(admin, 'gitdir'), 'utf8')).replace(/\r?\n$/, '');
  const symbolic = output(await runGit(cwd, ['symbolic-ref', '--no-recurse', 'HEAD'])).trim();
  if (!backlink || !samePath(path.resolve(admin, backlink), path.join(cwd, '.git')) || symbolic !== ref) {
    throw new Error('the checkout does not match the registered branch');
  }
  const operation = /^(?:rebase-merge|rebase-apply|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_START|sequencer|index\.lock)$/;
  if ((await fs.readdir(admin)).some((entry) => operation.test(entry))) return 'Git operation in progress';
  const status = ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none'];
  if (output(await runGit(cwd, status))) return 'dirty checkout';

  const merged = await mergedInto(project, head, ref, bases);
  if (!merged) {
    const upstream = (await missionRefs(cwd, ref)).find((entry) => entry.ref === ref)?.upstream;
    if (!await isPushed(project, head, upstream)) {
      return 'branch not merged and has no verified push of all its commits';
    }
  }

  const links = await safeLinks(cwd);
  if (typeof links === 'string') return links;
  const current = (await listWorktrees(project)).slice(1).find((entry) => samePath(entry.cwd, cwd));
  if (!current || current.blocked || current.ref !== ref || current.head !== head) throw new Error('the worktree registration changed');
  if (output(await runGit(cwd, status))) return 'dirty checkout';
  for (const link of links) {
    if (!(await fs.lstat(link)).isSymbolicLink()) throw new Error('a linked folder changed during cleanup');
    await fs.unlink(link);
  }
  // Never force or prune. Git is the final veto if the tree has become dirty or locked.
  output(await runGit(project, ['worktree', 'remove', '--', cwd]));
  result.removed.push(cwd);
  if (merged) {
    const currentHead = output(await runGit(project, ['show-ref', '--verify', '--hash', ref])).trim();
    if (currentHead !== head || !await mergedInto(project, head, ref, bases)) throw new Error('branch or base changed; local branch kept');
    // -d would check the branch's configured upstream, not the merge base verified above.
    output(await runGit(project, ['branch', '-D', '--', ref.slice(LOCAL_REF.length)]));
  } else {
    result.kept.push(`${ref.slice(LOCAL_REF.length)}: pushed, not merged; branch kept`);
  }
}

/** Scan even ignored directories without traversing links. Keep submodules and hidden index entries conservative. */
async function safeLinks(cwd: string): Promise<string[] | string> {
  const tracked = new Set<string>();
  const index = output(await runGit(cwd, ['ls-files', '-v', '--stage', '-z']));
  for (const entry of index.split('\0').filter(Boolean)) {
    const match = /^H (?:100644|100755|120000) [a-f0-9]+ 0\t(.+)$/s.exec(entry);
    if (!match?.[1]) return 'index contains hidden entries, conflicts or submodules';
    tracked.add(match[1]);
  }
  const links: string[] = [];
  const pending = [''];
  for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
    for (const entry of await fs.readdir(path.join(cwd, dir), { withFileTypes: true })) {
      if (!dir && entry.name === '.git' && entry.isFile()) continue;
      const name = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.name.toLowerCase() === '.git') return `contains a nested Git repository (${name})`;
      if (entry.isDirectory()) pending.push(name);
      else if (entry.isSymbolicLink()) {
        // Unlinking a tracked link would dirty the worktree and prevent unforced removal.
        if (tracked.has(name)) return `contains a tracked link (${name})`;
        links.push(path.join(cwd, name));
      } else if (entry.isFile()) tracked.delete(name);
      else return `contains an unsupported entry (${name})`;
    }
  }
  if (tracked.size) throw new Error('tracked files are missing');
  return links;
}
