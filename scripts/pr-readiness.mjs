#!/usr/bin/env node
/**
 * node scripts/pr-readiness.mjs check --pr <n> [--plan <file> | --plan-from-base]
 *   --record <file> --current <snapshot.json> [--review <file>] [--verdict <file>]
 * For `merge`, pass --expect-head <sha> [--subject <title>]; --plan is check-only.
 * Run in the PR's repo, with the observed base and head already available locally
 * for base planning. Use --available <id,...> to override its prerequisite defaults.
 * Supply only trusted inputs: --plan is a caller-supplied base-generated plan;
 * --current is independently fingerprinted for the observed head. Match plan IDs to
 * record criteria, and plan command/procedure to snapshot check. Merge requires a
 * top-level record patchId and the observed head in the record or a VERIFIED verdict.
 * Check warns about unbound proof without refusing on that warning alone.
 * Check is report-only. Human approvals and GitHub checks are separate from this
 * report; satisfy them before invoking merge. No branch protection is changed.
 * VOCS_READINESS_GH is a test-only seam (default gh); .js/.mjs/.cjs runs with Node.
 * Writes JSON to stdout. Exit 0 READY/merged, 1 NOT READY/refused/queued/failed,
 * 2 usage or unreadable/invalid inputs (including unreadable preflight PR data).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateEvidence } from './verify-evidence.mjs';

const usage = 'Usage: pr-readiness.mjs check|merge --pr <n> [--plan-from-base] --record <file> --current <file> [--review <file>] [--verdict <file>] (check only: --plan <file>; merge: --expect-head <sha> [--subject <title>])';
const note = 'Human approvals, GitHub checks, and this readiness report are separate. This report does not replace approvals or required CI.';
const sha = (value) => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const text = (value) => typeof value === 'string' && Boolean(value.trim());
const object = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function parseArgs([mode, ...args]) {
  const flags = new Map();
  const allowed = ['--pr', '--plan', '--plan-from-base', '--available', '--record', '--current', '--review', '--verdict'];
  if (mode === 'merge') allowed.push('--expect-head', '--subject');
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!allowed.includes(flag) || flags.has(flag)) throw new Error(usage);
    const value = flag === '--plan-from-base' ? true : args[++i];
    if (value !== true && (value === undefined || value.startsWith('--') || (!text(value) && flag !== '--available'))) throw new Error(usage);
    flags.set(flag, value);
  }
  if (mode === 'merge' && flags.has('--plan')) throw new Error('merge does not accept --plan; it always runs the base planner');
  if (!['check', 'merge'].includes(mode) || !/^[1-9]\d*$/.test(flags.get('--pr') ?? '') ||
    !flags.has('--record') || !flags.has('--current') ||
    (flags.has('--plan') && (flags.has('--plan-from-base') || flags.has('--available'))) ||
    (mode === 'merge' && !sha(flags.get('--expect-head')))) throw new Error(usage);
  return { mode, flags };
}

function parseJson(data, label) {
  try {
    return JSON.parse(data);
  } catch {
    throw new Error(`${label}: invalid JSON`);
  }
}

function readJson(path, label, allowMissing = false) {
  if (!path && allowMissing) return undefined;
  let data;
  try {
    data = readFileSync(path, 'utf8');
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return undefined;
    throw new Error(`${label}: cannot read file (${error.code ?? 'read error'})`);
  }
  return parseJson(data, label);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...options });
  if (result.status !== 0) {
    return { ok: false, detail: result.error?.message || result.stderr.trim() || `exit ${result.signal ?? result.status}` };
  }
  return { ok: true, stdout: result.stdout };
}

function stdout(result, label) {
  if (!result.ok) throw new Error(`${label}: ${result.detail}`);
  return result.stdout;
}

function gh(...args) {
  const executable = process.env.VOCS_READINESS_GH || 'gh';
  return /\.[cm]?js$/i.test(executable) ? run(process.execPath, [executable, ...args]) : run(executable, args);
}

function view(pr, fields) {
  return parseJson(stdout(gh('pr', 'view', pr, '--json', fields), 'gh pr view'), 'gh pr view');
}

function basePlan(base, head, available) {
  const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' };
  const source = stdout(run('git', ['show', `${base}:scripts/check-plan.mjs`], { env }), 'read base planner');
  const gitDir = stdout(run('git', ['rev-parse', '--absolute-git-dir'], { env }), 'locate repository').trimEnd();
  // Node resolves the planner entry point before the planner compares it to argv[1].
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'vocs readiness planner-'));
  try {
    const planner = join(temp, 'base-planner.mjs');
    writeFileSync(planner, source);
    // The planner can discover suites by loading candidate code in a clean candidate
    // checkout. Use only the real object store; give it no files to discover or run.
    const workTree = join(temp, 'empty');
    mkdirSync(workTree);
    const args = [planner, '--repo', process.cwd(), '--base', base, '--candidate', head];
    if (available !== undefined) args.push('--available', available);
    const result = run(process.execPath, args, {
      env: { ...env, GIT_DIR: gitDir, GIT_WORK_TREE: workTree, GIT_INDEX_FILE: join(temp, 'index') },
    });
    return parseJson(stdout(result, 'run base planner'), 'base plan');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function assertPlan(plan) {
  if (plan?.version !== 1 || !sha(plan.base) || !sha(plan.candidate) || typeof plan.trusted !== 'boolean' ||
    !text(plan.policySource) || typeof plan.plannerChanged !== 'boolean' ||
    (plan.empty !== undefined && typeof plan.empty !== 'boolean') ||
    !Array.isArray(plan.checks) || !Array.isArray(plan.proposed)) throw new Error('plan: invalid check plan');
  for (const list of [plan.checks, plan.proposed]) {
    const ids = new Set();
    for (const check of list) {
      if (!text(check?.id) || ids.has(check.id) || typeof check.required !== 'boolean' ||
        Number(text(check.command)) + Number(text(check.procedure)) !== 1 ||
        !['selected', 'blocked'].includes(check.status) ||
        (check.status === 'blocked' && (!Array.isArray(check.blockedBy) || !check.blockedBy.length || !check.blockedBy.every(text)))) {
        throw new Error('plan: invalid or duplicate check');
      }
      ids.add(check.id);
    }
  }
}

const statusCodes = { FAIL: 'check-failed', BLOCKED: 'check-blocked', 'NOT RUN': 'check-not-run' };

function check(mode, flags) {
  const pr = flags.get('--pr');
  const { headRefOid: head, baseRefOid: base, baseRefName, state, isDraft } = view(pr, 'headRefOid,baseRefOid,baseRefName,state,isDraft') ?? {};
  if (!sha(head) || !sha(base) || !text(baseRefName) || !['OPEN', 'CLOSED', 'MERGED'].includes(state) || typeof isDraft !== 'boolean') {
    throw new Error('gh pr view: invalid PR metadata');
  }
  const plan = flags.has('--plan') ? readJson(flags.get('--plan'), 'plan') : basePlan(base, head, flags.get('--available'));
  assertPlan(plan);
  const annotated = readJson(flags.get('--record'), 'record');
  if (!object(annotated)) throw new Error('record: expected an object');
  const { head: recordHead, patchId, ...record } = annotated;
  if ((recordHead !== undefined && !sha(recordHead)) || (patchId !== undefined && !sha(patchId))) throw new Error('record: invalid head or patchId');
  const current = readJson(flags.get('--current'), 'current');
  const review = readJson(flags.get('--review'), 'review', true);
  const verdict = flags.has('--verdict') ? readJson(flags.get('--verdict'), 'verdict') : undefined;
  if (review !== undefined && (!sha(review?.head) || !sha(review.patchId) || !Array.isArray(review.reviewers) ||
    !review.reviewers.length || !Array.isArray(review.blocking) || !text(review.ts))) throw new Error('review: invalid review record');
  if (verdict !== undefined && (!sha(verdict?.head) || !sha(verdict.patchId) || !['VERIFIED', 'NOT VERIFIED', 'INCONCLUSIVE'].includes(verdict.verdict))) {
    throw new Error('verdict: invalid verdict record');
  }

  const comparison = validateEvidence(record, current);
  if (comparison.exitCode === 2) throw new Error(comparison.problems.join('; '));
  const reasons = [];
  const reason = (code, detail) => reasons.push({ code, detail });
  if (state !== 'OPEN') reason('pr-not-open', `PR state is ${state}`);
  if (isDraft) reason('pr-draft', 'PR is a draft');
  if (!plan.trusted || plan.policySource !== 'base') reason('plan-untrusted', 'Plan policy is not trusted from the base commit');
  if (plan.plannerChanged) reason('planner-changed', 'Planner inputs differ between base and candidate');
  const required = plan.checks.filter((item) => item.required).sort((a, b) => compare(a.id, b.id));
  if (plan.empty || !required.length) reason('plan-empty', 'Plan has no required proof selected');
  if (plan.candidate !== head) reason('plan-stale', `Plan candidate ${plan.candidate} differs from observed head ${head}`);
  if (plan.base !== base) reason('plan-stale', `Plan base ${plan.base} differs from observed base ${base}`);
  if (recordHead && recordHead !== head) reason('head-moved', `Record head ${recordHead} differs from observed head ${head}`);
  if (verdict && verdict.head !== head) reason('head-moved', `Verdict head ${verdict.head} differs from observed head ${head}`);
  if (verdict && (verdict.verdict !== 'VERIFIED' || (patchId && verdict.patchId !== patchId))) {
    reason('verdict-stale', 'Verdict is not VERIFIED for the recorded patch');
  }
  const warnings = [];
  const verdictBindsHead = verdict?.head === head && verdict.verdict === 'VERIFIED';
  if (!patchId || (recordHead !== head && !verdictBindsHead)) {
    const unbound = { code: 'proof-unbound', detail: 'Proof requires a record patch ID and the observed head in the record or a VERIFIED verdict' };
    (mode === 'merge' ? reasons : warnings).push(unbound);
  }
  if (!review) reason('review-missing', 'No review record supplied');
  else {
    if (review.head !== head) reason('review-stale', `Review head ${review.head} differs from observed head ${head}`);
    if ((patchId && review.patchId !== patchId) || (verdict && review.patchId !== verdict.patchId)) {
      reason('review-stale', 'Review patch ID differs from supplied proof');
    }
    if (review.blocking.length) reason('review-stale', `Review lists ${review.blocking.length} blocking finding(s)`);
  }

  // The plan defines what is required now. Ignore retired and optional outcomes,
  // but use the portable verifier for shape checks and exact fingerprint comparisons.
  const records = new Map(record.entries.map((entry) => [entry.criterion, entry]));
  const snapshots = new Map(current.entries.map((entry) => [entry.criterion, entry]));
  const reuse = required.map((item) => {
    const { id } = item;
    const before = records.get(id);
    const now = snapshots.get(id);
    const problems = [];
    const issue = (code, detail) => {
      reason(code, `${id}: ${detail}`);
      problems.push(detail);
    };
    if (item.status === 'blocked') issue('check-blocked', `Blocked by ${item.blockedBy.join(', ')}`);
    if (!before) issue('check-not-collected', 'MISSING from record');
    else if (statusCodes[before.status] && !(item.status === 'blocked' && before.status === 'BLOCKED')) {
      issue(statusCodes[before.status], before.status);
    }
    if (!now) issue('stale-inputs', 'MISSING from current inputs');
    else if (!now.required || now.check !== (item.command ?? item.procedure)) {
      issue('stale-inputs', 'Current check or required flag differs from the plan');
    } else if (before) {
      const freshness = validateEvidence({ ...record, entries: [before] }, { ...current, entries: [now] });
      for (const problem of freshness.problems) {
        if (problem === `${JSON.stringify(id)}: ${before.status}`) continue; // Already reported the outcome.
        issue('stale-inputs', problem);
      }
    }
    return problems.length ? { id, action: 'rerun', reason: problems.join('; ') } : { id, action: 'carry-forward' };
  });
  reasons.sort((a, b) => compare(a.code, b.code) || compare(a.detail, b.detail));
  return { status: reasons.length ? 'NOT READY' : 'READY', pr, head, base, baseRefName, reasons, warnings, reuse, proposed: plan.proposed, note };
}

function merge(report, flags) {
  if (report.status !== 'READY') return { status: 'refused', reason: { code: 'not-ready', detail: 'Readiness preflight did not pass' } };
  const expected = flags.get('--expect-head');
  const pr = report.pr;
  let actual;
  try {
    actual = view(pr, 'headRefOid')?.headRefOid;
    if (!sha(actual)) throw new Error('gh pr view: invalid re-read head');
  } catch (error) {
    return { status: 'refused', reason: { code: 'head-reread-failed', detail: error.message } };
  }
  if (actual !== expected || actual !== report.head) {
    return { status: 'refused', reason: { code: 'head-moved', detail: `Observed ${actual}; expected ${expected} with preflight at ${report.head}` } };
  }
  const args = ['pr', 'merge', pr, '--squash', '--match-head-commit', expected];
  if (flags.has('--subject')) args.push(`--subject=${flags.get('--subject')}`);
  const attempt = gh(...args);
  try {
    const { state, mergedAt, mergeCommit, headRefOid, mergeStateStatus, autoMergeRequest } =
      view(pr, 'state,mergedAt,mergeCommit,headRefOid,mergeStateStatus,autoMergeRequest') ?? {};
    const observed = { state, mergedAt, mergeCommit, headRefOid, mergeStateStatus };
    if (state === 'MERGED' && headRefOid === expected) {
      return { status: 'merged', ...observed, ...(!attempt.ok && { warning: `gh pr merge failed: ${attempt.detail}` }) };
    }
    if (state === 'OPEN' && (object(autoMergeRequest) || ['QUEUED', 'IN_QUEUE', 'MERGE_QUEUE'].includes(mergeStateStatus))) {
      return { status: 'queued', ...observed, detail: 'PR is still open with auto-merge enabled or in the merge queue' };
    }
    const detail = state === 'MERGED' ? `Merged PR head ${headRefOid ?? '(missing)'} does not match expected head ${expected}` :
      attempt.ok ? 'GitHub did not confirm a merge or queue entry' : attempt.detail;
    return { status: 'failed', ...observed, detail };
  } catch (error) {
    return { status: 'failed', detail: `Merge outcome not confirmed: ${error.message}` };
  }
}

/** Execute the CLI; returns its exit code and JSON payload without writing to stdout. */
export function runReadiness(args) {
  try {
    const { mode, flags } = parseArgs(args);
    const report = check(mode, flags);
    if (mode === 'check') return { exitCode: report.status === 'READY' ? 0 : 1, report };
    const outcome = merge(report, flags);
    return { exitCode: outcome.status === 'merged' ? 0 : 1, report: { ...report, merge: outcome } };
  } catch (error) {
    return { exitCode: 2, report: { status: 'ERROR', error: error.message } };
  }
}

function isMainByPath() {
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (import.meta.main ?? isMainByPath()) {
  const { exitCode, report } = runReadiness(process.argv.slice(2));
  console.log(JSON.stringify(report));
  process.exitCode = exitCode;
}
