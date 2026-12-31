/** Git plumbing facade behind the Changes/Branches panels, worktrees, and GitHub /pr & /merge flows. */
export { gh, gitFolderBranch, gitRoot, setGitDiagnostics, setGitLog } from './git/exec';
export { gitCommit, gitDiff, gitRangeEvidence, gitRevertFile, gitStageAll, gitSummary } from './git/working-tree';
export { gitCreateGitHubRepo, gitGithubIdentity, gitInit, gitPush, gitSetIdentity, gitSetRemote, gitSetupStatus, isRemoteUrl } from './git/setup';
export {
  branchGitState,
  gitCreatePr,
  gitIssueComments,
  gitIssues,
  gitMergedHeads,
  gitMergePr,
  gitPrFacts,
  gitRetest,
  gitTestedBase,
  gitTestedChecks,
  gitPrMap,
  gitPullRequest,
  gitPullRequestComments,
  gitPullRequests,
  repoSlug,
  type BranchGitState,
  type PrComment,
  type PrFacts,
  type PrInfo,
  type PrRef,
  type SessionPrQuery
} from './git/github';
export {
  confinedWorktreeRoot,
  createForkWorktree,
  createWorktree,
  excludeVocsCodeDir,
  gitIdentityFacts,
  gitResolveCommit,
  gitWorktrees,
  removeWorktree,
  restoreWorktree,
  slugify,
  worktreeAddForBranch,
  WorktreeDirtyError
} from './git/worktrees';
export {
  gitBranches,
  gitBranchesOverview,
  gitDeleteBranch,
  gitFetchPrune,
  gitPruneWorktrees,
  gitUpdateBranch,
  parseUpstreamTrack,
  pickBase
} from './git/branches';
