import type {
  FsEntry,
  GitBranchInfo,
  GitBranchOverview,
  GitCommentList,
  GitIssueList,
  GitMergePreview,
  GitMergeRequest,
  GitPullRequestDetail,
  GitPullRequestList,
  GitSetupStatus,
  GitSummary,
  ModelRef
} from '../types';
import type { WorkspaceImage } from '../image-files';

/** Paths are session/workspace-relative, with forward slashes. Incomplete scans cannot pick a file. */
export type WorkspaceFileResolution =
  | { status: 'resolved'; path: string; kind: 'file' | 'directory' }
  | { status: 'ambiguous'; paths: string[] }
  | { status: 'missing' }
  | { status: 'incomplete' };

/** Git, GitHub and workspace files. Part of `IpcContract` in ../ipc.ts. */
export interface GitFsContract {
  'git:folderBranch': [{ projectRoot: string }, { branch?: string; detached?: boolean }];
  /** Pre-session probe for a folder the dialog is configuring: worktree isolation needs a git repository. */
  'git:folderIsRepo': [{ projectRoot: string }, { isRepo: boolean }];
  /** Pre-session probe: the folder's local branches, offered as the new worktree branch's starting point. */
  'git:folderBranches': [{ projectRoot: string }, { current?: string; branches: string[] }];
  /** A worktree branch name for the intent of a first prompt: the background model's, or the offline one. */
  'git:suggestBranchName': [{ prompt: string; model?: ModelRef }, { name: string; source: 'model' | 'prompt' }];
  'git:summary': [{ sessionId: string }, GitSummary];
  'git:diff': [{ sessionId: string; path?: string; staged?: boolean }, { diff: string; error?: string }];
  'git:revert': [{ sessionId: string; path: string }, { ok: boolean; error?: string }];
  'git:stageAll': [{ sessionId: string }, { ok: boolean; error?: string }];
  'git:commit': [{ sessionId: string; message: string }, { ok: boolean; output: string }];
  /** Pushes the session's branch (or `head`, without checking it out) and opens a GitHub PR into `base` (needs gh). */
  'git:pr': [{ sessionId: string; base: string; head?: string }, { ok: boolean; url?: string; output?: string }];
  /** Merges the open PR for the session's branch (or `head`); `base`, when given, must match the PR's target. */
  'git:merge': [{ sessionId: string; base?: string; head?: string }, { ok: boolean; url?: string; output?: string }];
  'git:mergeCard': [{ sessionId: string; itemId: string; action: 'dismiss' } | { sessionId: string; itemId: string; action: 'squash' | 'merge'; url: string; head: string; base: string; title: string; body: string }, { ok: boolean; output?: string }];
  'git:mergePreview': [{ sessionId: string; url: string }, GitMergePreview | { error: string }];
  'git:mergePullRequest': [GitMergeRequest & { sessionId: string }, { ok: boolean; url?: string; output?: string }];
  'git:branches': [{ sessionId: string }, { current?: string; branches: GitBranchInfo[] }];
  /** Branches-panel housekeeping: per-branch age, ahead/behind, merged state and worktree binding. */
  'git:branchesOverview': [{ sessionId: string }, GitBranchOverview];
  /** Guided git setup: whether the folder is a repository and how far the GitHub connection has come. */
  'git:setupStatus': [{ sessionId: string }, GitSetupStatus];
  'git:init': [{ sessionId: string }, { ok: boolean; error?: string }];
  /** Stages everything and commits; an empty folder gets an empty initial commit so it can be pushed. */
  'git:initialCommit': [{ sessionId: string; message: string }, { ok: boolean; output: string }];
  /** Points `origin` at a pasted repository URL, replacing an existing origin. */
  'git:setRemote': [{ sessionId: string; url: string }, { ok: boolean; error?: string }];
  /** Pushes the current branch to origin with `-u`; never prompts for credentials. */
  'git:push': [{ sessionId: string }, { ok: boolean; output: string }];
  /** Creates a GitHub repository with gh, sets origin and pushes (needs an authenticated gh). */
  'git:createGitHubRepo': [{ sessionId: string; name: string; private: boolean }, { ok: boolean; url?: string; output?: string }];
  /** Sets the git author identity so the first commit can be created; `global` writes the machine-wide config. */
  'git:setIdentity': [{ sessionId: string; name: string; email: string; global: boolean }, { ok: boolean; error?: string }];
  /** Reads the signed-in GitHub account's name and email (noreply when private) to prefill the identity. */
  'git:githubIdentity': [{ sessionId: string }, { ok: boolean; login?: string; name?: string; email?: string; error?: string }];
  'git:deleteBranch': [{ sessionId: string; branch: string; force?: boolean }, { ok: boolean; error?: string }];
  /** Fast-forwards a local branch to its upstream, whether or not it is checked out. */
  'git:updateBranch': [{ sessionId: string; branch: string }, { ok: boolean; error?: string }];
  'git:removeWorktree': [{ sessionId: string; path: string }, { ok: boolean; error?: string }];
  'git:pruneWorktrees': [{ sessionId: string }, { ok: boolean; output: string }];
  'git:fetchPrune': [{ sessionId: string }, { ok: boolean; output: string }];
  /** Pulls the repo's pull requests (all states) from GitHub through gh, for the Git panel's PR view. */
  'git:pullRequests': [{ sessionId: string }, GitPullRequestList];
  /** Loads the exact GitHub pull request and conversation named by a desktop transcript link. */
  'git:pullRequest': [{ sessionId: string; url: string }, GitPullRequestDetail];
  /** Resolves the session's `owner/repo` GitHub slug from origin so transcripts can link `PR #N`. */
  'git:repoSlug': [{ sessionId: string }, string | null];
  /** Pulls the repo's issues (all states) from GitHub through gh, for the Git panel's Issues view. */
  'git:issues': [{ sessionId: string }, GitIssueList];
  /** Pulls one issue's conversation comments through gh, for the Git panel's issue preview. */
  'git:issueComments': [{ sessionId: string; number: number }, GitCommentList];
  /** Pulls one pull request's conversation comments through gh, for the Git panel's PR preview. */
  'git:prComments': [{ sessionId: string; number: number }, GitCommentList];

  'fs:list': [{ sessionId: string; relPath?: string }, FsEntry[]];
  'fs:search': [{ sessionId: string; query: string; limit?: number }, string[]];
  'fs:searchProject': [{ projectRoot: string; query: string; limit?: number }, string[]];
  /** Exact file first, then a bounded component-suffix search within the session's workspace. */
  'fs:resolve': [{ sessionId: string; path: string }, WorkspaceFileResolution];
  /** `binary` comes with empty content. `readOnly` excludes placeholders and protected files from editing. */
  'fs:read': [{ sessionId: string; path: string; maxBytes?: number }, { content: string; truncated: boolean; binary?: boolean; readOnly?: boolean }];
  /** Desktop Save: replace only existing workspace text that still matches the original read bytes.
   * Both strings are literal UTF-8 text, including any BOM and line endings. */
  'fs:writeText': [{ sessionId: string; path: string; content: string; expectedContent: string }, void];
  /** An image file as base64 for the Files panel preview; null outside the workspace or for a non-image path. */
  'fs:readImage': [{ sessionId: string; path: string }, WorkspaceImage | null];
  /** Read-only preview of a local file outside the session folder. The path is absolute and the
   *  main process refuses network, device and relative forms before touching the filesystem. */
  'fs:readExternal': [{ path: string; maxBytes?: number }, { content: string; truncated: boolean; binary?: boolean; readOnly?: boolean }];
  'fs:readImageExternal': [{ path: string }, WorkspaceImage | null];
}
