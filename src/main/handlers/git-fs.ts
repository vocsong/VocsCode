/** Git repository/PR/worktree and workspace filesystem IPC handlers. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { FILE_PREVIEW_MAX_BYTES } from '../../shared/ipc';
import { githubRepoFromUrl, parseGitHubPullRequestUrl } from '../../shared/github-pull-request';
import {
  gitBranches,
  gitBranchesOverview,
  gitCommit,
  gitCreateGitHubRepo,
  gitCreatePr,
  gitDeleteBranch,
  gitDiff,
  gitFetchPrune,
  gitFolderBranch,
  gitGithubIdentity,
  gitInit,
  gitIssueComments,
  gitIssues,
  gitMergePr,
  gitPruneWorktrees,
  gitPullRequest,
  gitPullRequestComments,
  gitPullRequests,
  gitPush,
  gitRangeEvidence,
  gitRevertFile,
  gitRoot,
  gitSetIdentity,
  gitSetRemote,
  gitSetupStatus,
  gitStageAll,
  gitSummary,
  gitUpdateBranch,
  gitWorktrees,
  repoSlug,
  type SessionPrQuery
} from '../git';
import { mergePullRequest, previewMerge } from '../git/pr-merge';
import { computeJob } from '../bot-compute-gate';
import type { PrResult } from '../git/exec';
import { BotPrivateFiles } from '../bots/private-files';
import { errorMessage } from '../util/async';
import { forceDropWorktree } from '../worktree-lifecycle';
import {
  listWorkspaceFiles,
  readLocalFile,
  readLocalImage,
  readWorkspaceFile,
  readWorkspaceImage,
  resolveWorkspaceFile,
  validateWorkspaceFileTarget,
  writeWorkspaceText
} from '../workspace-files';
import { fuzzyMatch, localAbsolutePath, sessionIdSchema, type HandlerContext } from './context';

export function registerGitFsHandlers(ctx: HandlerContext): void {
  const { deps, handle, cwdOf, sessionMeta, knowledgeScopeOf, pickedFolders, scheduleGitnexus } = ctx;
  const { settings, sessions } = deps;
  const privateFiles = () => new BotPrivateFiles(deps.desktop.userDataPath());
  // Cache resolved `owner/repo` slugs per checkout cwd so transcript PR shorthand does not spawn
  // git repeatedly; null/failed lookups are never cached so a newly added remote is seen immediately.
  const repoSlugCache = new Map<string, Promise<string | null>>();
  const cachedRepoSlug = (cwd: string): Promise<string | null> => {
    let pending = repoSlugCache.get(cwd);
    if (!pending) {
      pending = repoSlug(cwd)
        .then((slug) => {
          if (!slug) {
            if (repoSlugCache.get(cwd) === pending) repoSlugCache.delete(cwd);
            return null;
          }
          return slug;
        })
        .catch(() => {
          if (repoSlugCache.get(cwd) === pending) repoSlugCache.delete(cwd);
          return null;
        });
      repoSlugCache.set(cwd, pending);
    }
    return pending;
  };

  // Neither probe takes a session id, so both gate on a folder the app already knows about (or one
  // the local user just picked): an invoking caller must not be able to walk the host's disk.
  const knownFolder = (projectRoot: string) =>
    !!projectRoot?.trim() && (pickedFolders.has(projectRoot) || settings.get().folders.includes(projectRoot) ||
      sessions.list({ refreshGit: false }).some((s) => s.config.projectRoot === projectRoot));

  handle('git:folderBranch', ({ projectRoot }) => (knownFolder(projectRoot) ? gitFolderBranch(projectRoot) : {}));
  // The new-session dialog disables worktree isolation for a folder that has no repository, because
  // `git worktree add` there fails the whole session creation.
  handle('git:folderIsRepo', async ({ projectRoot }) => ({ isRepo: knownFolder(projectRoot) ? !!(await gitRoot(projectRoot)) : false }));
  handle('git:suggestBranchName', ({ prompt, model }) => sessions.suggestBranchName(typeof prompt === 'string' ? prompt : '', model));
  // What a new worktree branch may start from, chosen in the same dialog.
  handle('git:folderBranches', async ({ projectRoot }) => {
    if (!knownFolder(projectRoot) || !(await gitRoot(projectRoot))) return { branches: [] };
    const { current, branches } = await gitBranches(projectRoot);
    return { ...(current ? { current } : {}), branches: branches.map((b) => b.name) };
  });

  handle('git:summary', ({ sessionId }) => gitSummary(cwdOf(sessionId), privateFiles()));
  handle('git:diff', ({ sessionId, path: p, staged }) => gitDiff(cwdOf(sessionId), p, staged, privateFiles()));
  handle('git:revert', ({ sessionId, path: p }) => gitRevertFile(cwdOf(sessionId), p, privateFiles()));
  handle('git:stageAll', ({ sessionId }) => gitStageAll(cwdOf(sessionId), privateFiles()));
  handle('git:commit', async ({ sessionId, message }) => {
    const r = await gitCommit(cwdOf(sessionId), message, privateFiles());
    if (r.ok) {
      void deps.knowledge?.recordEpisode(knowledgeScopeOf(sessionId), {
        kind: 'commit',
        sessionId,
        summary: message.trim().split('\n')[0].slice(0, 200),
        detail: r.output.slice(-600),
        at: new Date().toISOString()
      });
      const session = sessionMeta(sessionId);
      if (session) scheduleGitnexus(session, 'commit');
    }
    return r;
  });

  // Local /pr and /merge run outside a turn, so nothing else triggers the sidebar's PR state check.
  // The outcome is recorded as a persistent transcript note so it survives a restart (local-only
  // info lines from the renderer do not). PRs opened from another session's agent branch must
  // not be attributed to this one; transcript PR references, the other sessions' branch names
  // and the activity window keep the fallback honest.
  const prQueryOf = async (sessionId: string): Promise<SessionPrQuery> => {
    const m = sessionMeta(sessionId);
    if (!m) return {};
    return {
      prRefs: await sessions.sessionPrRefs(sessionId),
      branches: m.worktreeBranch ? [m.worktreeBranch] : [],
      excludeBranches: sessions.list().filter((s) => s.id !== sessionId && s.worktreeBranch).map((s) => s.worktreeBranch!),
      extraRoots: await sessions.knownRepoRoots(sessionId),
      createdAfter: m.createdAt,
      updatedBefore: m.updatedAt
    };
  };

  handle('git:pr', async ({ sessionId, base, head }) => {
    const r = await gitCreatePr(cwdOf(sessionId), base, head);
    sessions.note(sessionId, r.ok ? `PR opened${head ? ` for ${head}` : ''}: ${r.url ?? ''}`.trim() : `PR failed: ${r.output ?? 'unknown error'}`, r.ok ? 'info' : 'error');
    if (r.ok) deps.log('info', `[${sessionId}] PR opened${head ? ` for ${head}` : ''}: ${r.url ?? ''}`.trim());
    else deps.log('warn', `[${sessionId}] PR creation failed: ${(r.output ?? 'unknown error').trim().slice(0, 600)}`);
    if (r.ok) sessions.refreshGitState(sessionId);
    if (r.ok) {
      const session = sessionMeta(sessionId);
      if (session) scheduleGitnexus(session, 'pull-request');
      // PR reflection: the commits and a bounded patch are reflected over the whole wiki, then
      // ingested automatically. Gathering evidence is best-effort; the PR itself already succeeded.
      const evidence = await gitRangeEvidence(cwdOf(sessionId), base, head).catch(() => ({ commits: [], diff: '' }));
      const detail = [r.url, evidence.commits.length ? `Commits:\n${evidence.commits.join('\n')}` : '', evidence.diff ? `Diff:\n${evidence.diff}` : '']
        .filter(Boolean)
        .join('\n\n')
        .slice(0, 14_000);
      void deps.knowledge?.reflectPr(knowledgeScopeOf(sessionId), {
        kind: 'pr',
        sessionId,
        summary: `PR into ${base}${head ? ` from ${head}` : ''}`,
        detail,
        at: new Date().toISOString()
      });
    }
    return r;
  });

  const recordMerge = (sessionId: string, r: PrResult, base?: string, head?: string) => {
    sessions.note(sessionId, r.ok ? `Merged${head ? ` ${head}` : ''}: ${r.url ?? 'PR merged'}` : r.output ?? 'Failed to merge the PR', r.ok ? 'info' : 'error');
    if (r.ok) deps.log('info', `[${sessionId}] PR merged${head ? ` (${head})` : ''}: ${r.url ?? ''}`.trim());
    else deps.log('warn', `[${sessionId}] PR merge failed: ${(r.output ?? 'unknown error').trim().slice(0, 600)}`);
    if (r.ok) {
      sessions.refreshGitState(sessionId);
      const session = sessionMeta(sessionId);
      if (session) scheduleGitnexus(session, 'merge');
      void deps.knowledge?.recordEpisode(knowledgeScopeOf(sessionId), {
        kind: 'merge',
        sessionId,
        summary: `Merged${head ? ` ${head}` : ''}${base ? ` into ${base}` : ''}`,
        detail: r.url,
        at: new Date().toISOString()
      });
    }
    return r;
  };

  handle('git:merge', async ({ sessionId, base, head }) => {
    const r = await gitMergePr(cwdOf(sessionId), base, head, head ? {} : await prQueryOf(sessionId));
    return recordMerge(sessionId, r, base, head);
  });

  const target = z.strictObject({
    sessionId: z.string(),
    url: z.string().refine((url) => parseGitHubPullRequestUrl(url)?.url === url, 'Invalid GitHub pull request link.')
  });
  handle('git:mergePreview', (input) => {
    const { sessionId, url } = target.parse(input);
    if (!sessionMeta(sessionId)) throw new Error('Session not found');
    return previewMerge(url);
  });
  // An agent can suggest a target but never submit a decision. Resolve the host's original
  // card, not a renderer-supplied draft, and hold the lock across both GitHub calls.
  const resolving = new Set<string>();
  handle('git:mergeCard', async (input) => {
    const args = z.discriminatedUnion('action', [
      z.strictObject({ sessionId: z.string(), itemId: z.string(), action: z.literal('dismiss') }),
      target.extend({ itemId: z.string(), action: z.enum(['squash', 'merge']), head: z.string().regex(/^[a-f0-9]{40}$/), base: z.string().min(1),
        title: z.string().min(1).max(1024).regex(/^[^\r\n\0]+$/), body: z.string().max(65536) })
    ]).parse(input);
    const { sessionId, itemId } = args;
    const meta = sessionMeta(sessionId);
    if (!meta || meta.archived || meta.config.permissionMode === 'plan') throw new Error('Unavailable in this session.');
    // The two compute windows must contend for the same durable, revision-bound card.
    if (computeJob(meta) !== undefined) throw new Error('Answer this request on the paired compute job.');
    if (resolving.has(itemId)) throw new Error('This merge request is already being handled.');
    resolving.add(itemId);
    try {
      const item = (await sessions.transcript(sessionId)).find((row) => row.id === itemId);
      if (item?.kind !== 'info' || !item.mergeRequest || item.mergeRequest.sessionId !== sessionId || item.mergeRequest.outcome) {
        throw new Error('This merge request is no longer pending.');
      }
      if (args.action === 'dismiss') {
        sessions.resolveMergeCard(sessionId, item, 'dismissed');
        return { ok: true };
      }
      const { url, head, base } = item.mergeRequest;
      if (args.url !== url || args.head !== head || args.base !== base) throw new Error('Review the original target first.');
      const method = args.action === 'squash' ? 'SQUASH' : 'MERGE';
      const result = await mergePullRequest({ url, head, base, method, title: args.title, body: args.body }, true);
      if (result.ok) sessions.resolveMergeCard(sessionId, item, 'merged', method);
      return recordMerge(sessionId, result, base, `${githubRepoFromUrl(url)}#${parseGitHubPullRequestUrl(url)?.number}`);
    } finally {
      resolving.delete(itemId);
    }
  });
  handle('git:mergePullRequest', async (input) => {
    const { sessionId, ...request } = target.extend({
      method: z.enum(['MERGE', 'SQUASH']), head: z.string().regex(/^[a-f0-9]{40}$/), base: z.string().min(1),
      title: z.string().trim().min(1).max(1024).regex(/^[^\r\n\0]+$/), body: z.string().max(65536)
    }).parse(input);
    if (!sessionMeta(sessionId)) throw new Error('Session not found');
    // A linked PR can belong to another repository. Name it in the session and project history.
    const label = `${githubRepoFromUrl(request.url)}#${parseGitHubPullRequestUrl(request.url)?.number}`;
    return recordMerge(sessionId, await mergePullRequest(request), request.base, label);
  });

  handle('git:branches', ({ sessionId }) => gitBranches(cwdOf(sessionId)));
  handle('git:branchesOverview', ({ sessionId }) => gitBranchesOverview(cwdOf(sessionId)));
  // Guided setup for a folder that is not a repository yet (or has no GitHub remote).
  handle('git:setupStatus', ({ sessionId }) => gitSetupStatus(cwdOf(sessionId)));
  handle('git:init', ({ sessionId }) => gitInit(cwdOf(sessionId)));
  handle('git:initialCommit', ({ sessionId, message }) => gitCommit(cwdOf(sessionId), message, privateFiles(), { initial: true }));
  handle('git:setRemote', async ({ sessionId, url }) => {
    const cwd = cwdOf(sessionId);
    const r = await gitSetRemote(cwd, url);
    if (r.ok) repoSlugCache.delete(cwd);
    return r;
  });
  handle('git:push', async ({ sessionId }) => {
    const r = await gitPush(cwdOf(sessionId));
    if (r.ok) sessions.refreshGitState(sessionId);
    return r;
  });
  handle('git:createGitHubRepo', async ({ sessionId, name, private: isPrivate }) => {
    const cwd = cwdOf(sessionId);
    const r = await gitCreateGitHubRepo(cwd, name, !!isPrivate);
    if (r.ok) {
      repoSlugCache.delete(cwd);
      sessions.refreshGitState(sessionId);
    }
    return r;
  });
  handle('git:setIdentity', ({ sessionId, name, email, global }) => gitSetIdentity(cwdOf(sessionId), name, email, !!global));
  handle('git:githubIdentity', ({ sessionId }) => gitGithubIdentity(cwdOf(sessionId)));
  handle('git:deleteBranch', ({ sessionId, branch, force }) => gitDeleteBranch(cwdOf(sessionId), branch, !!force));
  handle('git:updateBranch', ({ sessionId, branch }) => gitUpdateBranch(cwdOf(sessionId), branch));
  // Only registered worktrees may be removed; `path` must match one git reports so the
  // client cannot ask for an arbitrary directory deletion.
  handle('git:removeWorktree', async ({ sessionId, path: p }) => {
    const target = path.resolve(p);
    const cwd = cwdOf(sessionId);
    const { worktrees } = await gitWorktrees(cwd);
    const match = worktrees.find((w) => w.path === target);
    if (!match) return { ok: false, error: 'Not a registered worktree' };
    try {
      const bots = deps.bots;
      await forceDropWorktree({
        projectRoot: cwd,
        wtPath: target,
        branch: match.branch,
        label: match.branch ?? path.basename(target),
        sessionId,
        recordRestorePoint: bots ? (point) => bots.recordRestorePoint(point) : undefined,
        diagnostics: deps.diagnostics,
        log: deps.log
      });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errorMessage(e) };
    }
  });
  handle('git:pruneWorktrees', ({ sessionId }) => gitPruneWorktrees(cwdOf(sessionId)));
  handle('git:fetchPrune', ({ sessionId }) => gitFetchPrune(cwdOf(sessionId)));
  handle('git:pullRequests', ({ sessionId }) => gitPullRequests(cwdOf(sessionId)));
  handle('git:pullRequest', (input) => {
    const { sessionId, url } = z.strictObject({ sessionId: z.string(), url: z.string() }).parse(input);
    if (!sessionMeta(sessionId)) throw new Error('Session not found');
    return gitPullRequest(url);
  });
  handle('git:repoSlug', (input) => {
    const { sessionId } = z.strictObject({ sessionId: sessionIdSchema }).parse(input);
    return cachedRepoSlug(cwdOf(sessionId));
  });
  handle('git:issues', ({ sessionId }) => gitIssues(cwdOf(sessionId)));
  handle('git:issueComments', ({ sessionId, number }) => gitIssueComments(cwdOf(sessionId), number));
  handle('git:prComments', ({ sessionId, number }) => gitPullRequestComments(cwdOf(sessionId), number));

  handle('fs:resolve', async (input) => {
    const { sessionId, path: target } = z.strictObject({ sessionId: sessionIdSchema, path: z.string() }).parse(input);
    const relative = validateWorkspaceFileTarget(target);
    return resolveWorkspaceFile(cwdOf(sessionId), relative, privateFiles());
  });
  handle('fs:list', ({ sessionId, relPath }) => listWorkspaceFiles(cwdOf(sessionId), relPath, privateFiles()));
  const searchFiles = async (root: string, query: string, limit?: number) => {
    const q = query.toLowerCase();
    const max = limit ?? 30;
    const out: string[] = [];
    const policy = privateFiles();
    const skip = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.next', '.venv', 'venv', 'target', '.vocs-code']);
    const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
      if (out.length >= max || depth > 8) return;
      let entries: import('node:fs').Dirent[];
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (out.length >= max) return;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (!skip.has(e.name)) await walk(path.join(dir, e.name), r, depth + 1);
        } else if ((!q || fuzzyMatch(r.toLowerCase(), q)) && !(await policy.blocks(path.join(dir, e.name)))) out.push(r);
      }
    };
    await walk(root, '', 0);
    return out;
  };
  handle('fs:search', ({ sessionId, query, limit }) => searchFiles(cwdOf(sessionId), query, limit));
  handle('fs:searchProject', (input) => {
    const { projectRoot, query, limit } = z.strictObject({
      projectRoot: z.string().refine((root) => path.isAbsolute(root)),
      query: z.string().max(1024),
      limit: z.number().int().min(1).max(30).optional()
    }).parse(input);
    if (!knownFolder(projectRoot)) throw new Error('Choose a project folder before searching its files.');
    return searchFiles(projectRoot, query, limit);
  });
  handle('fs:read', ({ sessionId, path: p, maxBytes }) =>
    readWorkspaceFile(cwdOf(sessionId), p, maxBytes, async () => {
      try {
        validateWorkspaceFileTarget(p);
        return true;
      } catch {
        return false; // Inspection remains available for a target the preview cannot save.
      }
    }, privateFiles())
  );
  handle('fs:readImage', ({ sessionId, path: p }) => readWorkspaceImage(cwdOf(sessionId), p, privateFiles()));
  // A file named outside the session folder is read only on an explicit click, read-only, capped,
  // and never launched. `localAbsolutePath` refuses network, device and relative forms first.
  handle('fs:readExternal', ({ path: p, maxBytes }) => {
    const target = localAbsolutePath(p);
    if (!target) throw new Error('Only a local absolute path can be previewed.');
    return readLocalFile(target, maxBytes, privateFiles());
  });
  handle('fs:readImageExternal', ({ path: p }) => {
    const target = localAbsolutePath(p);
    return target ? readLocalImage(target, privateFiles()) : Promise.resolve(null);
  });
  handle('fs:writeText', async (input) => {
    const text = z.string().max(FILE_PREVIEW_MAX_BYTES, 'Text exceeds the preview size limit.');
    const { sessionId, path: target, content, expectedContent } = z
      .strictObject({
        sessionId: sessionIdSchema,
        path: z.string(),
        content: text,
        expectedContent: text
      })
      .parse(input);
    const relative = validateWorkspaceFileTarget(target);
    const cwd = cwdOf(sessionId);
    sessions.assertNotHousekeeping?.(sessionId);
    await writeWorkspaceText(cwd, relative, content, expectedContent, privateFiles());
  });
}
