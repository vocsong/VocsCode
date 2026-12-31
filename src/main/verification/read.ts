/**
 * Collects what is known about one pull request and hands it to `evaluateVerification`. Read only:
 * it opens record files, asks Git for objects and GitHub for facts. It runs no code of the project
 * and starts no check, so the checklist helper's output has to exist already.
 */
import type { VerificationView } from '../../shared/verification';
import { git as runGit, gh as runGh } from '../git/exec';
import { diskFs as fs } from '../util/disk-fs';
import { evaluateVerification, type RecordFile, type TrustedInputs, type VerificationInput } from './evaluate';
import { parsePullRequest, PULL_REQUEST_FIELDS, type PullRequestFacts } from './github';
import { sha256 } from './records';

const MAX_RECORD_BYTES = 16 * 1024 * 1024;

export interface VerificationRequest extends Pick<VerificationInput, 'runs' | 'decisions' | 'reviewers' | 'skips' | 'holds' | 'requireDifferentFamily'> {
  /** A checkout that has the target branch and the change; nothing in it is changed. */
  cwd: string;
  /** `owner/name`. */
  repository: string;
  pullRequest: number;
  /** Absolute paths of the engine's plan and report, and of the recorded checklist run. */
  files: { plan?: string | undefined; report?: string | undefined; checklist?: string | undefined };
  /** Files and decisions that can only be picked once the pull request is known. They replace those given here. */
  about?: (pullRequest: PullRequestFacts) => Promise<Pick<VerificationRequest, 'files' | 'decisions' | 'reviewers' | 'testedBases'>>;
  /** Hosted run address to the target commit it was merged with, where someone confirmed that. */
  testedBases?: Record<string, string>;
}

export interface VerificationReaders { git: typeof runGit; gh: typeof runGh }

export async function readRecord(file: string | undefined): Promise<RecordFile> {
  if (!file) return { state: 'missing' };
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return { state: 'unreadable' };
    const bytes = await fs.readFile(file);
    return { state: 'read', value: JSON.parse(bytes.toString('utf8')), sha256: sha256(bytes) };
  } catch (error) {
    return { state: error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

export async function readVerification(request: VerificationRequest, { git, gh }: VerificationReaders = { git: runGit, gh: runGh }): Promise<VerificationView> {
  const { cwd, repository } = request;
  // Replacement refs could show other contents under the same commit id.
  const query = async (...args: string[]): Promise<string | undefined> => {
    const result = await git(cwd, ['--no-replace-objects', ...args]);
    return result.code === 0 && !result.truncated ? result.stdout : undefined;
  };
  const ask = async (...args: string[]): Promise<string | undefined> => {
    const result = await gh(undefined, args);
    return result.code === 0 && !result.truncated ? result.stdout : undefined;
  };
  const answer = await ask('pr', 'view', String(request.pullRequest), '--repo', repository, '--json', PULL_REQUEST_FIELDS);
  const asked = parsePullRequest(parseJson(answer), request.testedBases);
  const { files, decisions, reviewers, testedBases } = asked && request.about ? await request.about(asked) : request;
  const pullRequest = asked && parsePullRequest(parseJson(answer), testedBases);
  const [plan, report, checklist] = await Promise.all([readRecord(files.plan), readRecord(files.report), readRecord(files.checklist)]);

  let trusted: TrustedInputs | undefined;
  let changedPaths: string[] | undefined;
  let targetTip: string | undefined;
  if (pullRequest) {
    const { base, head, baseBranch } = pullRequest;
    const [policyText, policyBlob, helperBlob, mergeBase, tip] = await Promise.all([
      query('cat-file', 'blob', `${base}:.vstack/policy.json`),
      query('rev-parse', '--verify', '--end-of-options', `${base}:.vstack/policy.json`),
      query('rev-parse', '--verify', '--end-of-options', `${base}:.vstack/develop.mjs`),
      query('merge-base', base, head),
      ask('api', `repos/${repository}/commits/${encodeURIComponent(baseBranch)}`, '--jq', '.sha')
    ]);
    if (policyText !== undefined && policyBlob) {
      trusted = { policy: parseJson(policyText), policySha256: sha256(policyText), policyBlob: policyBlob.trim(), helperBlob: helperBlob?.trim() ?? null };
    }
    if (mergeBase) {
      changedPaths = (await query('diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', mergeBase.trim(), head))?.split('\0').filter(Boolean);
    }
    targetTip = /^[a-f0-9]{40}$/.exec(tip?.trim() ?? '')?.[0];
  }
  return evaluateVerification({
    repository, number: request.pullRequest, pullRequest, targetTip, trusted, changedPaths, plan, report, checklist,
    runs: request.runs, decisions, reviewers, skips: request.skips, holds: request.holds,
    requireDifferentFamily: request.requireDifferentFamily
  });
}

function parseJson(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}
