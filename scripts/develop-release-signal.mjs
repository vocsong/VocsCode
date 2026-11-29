#!/usr/bin/env node
/**
 * Reports the release tier's result on develop pushes in one tracking issue. CI runs the full
 * offline suite and the Windows jobs on every push to develop, but nothing blocks on them, so a
 * failure would go unseen until the ship PR. A red run opens the issue (or comments on the open
 * one) with the run link, the failing jobs and the commit; a later green run closes it.
 *
 * Runs from .github/workflows/develop-release-signal.yml with GH_TOKEN, REPO, RUN_ID, RUN_URL,
 * HEAD_SHA and CONCLUSION from the completed CI run.
 */
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const TRACKING_TITLE = 'develop release-tier failing';

const RED = new Set(['failure', 'timed_out']);
const PASSING_JOB = new Set(['success', 'skipped', 'neutral']);

/**
 * Decide what one completed CI run means for the tracking issue.
 * @param {{ conclusion: string, jobs: { name: string, conclusion: string | null }[], sha: string, runUrl: string, openIssue?: number }} input
 * @returns {{ action: 'open' | 'comment' | 'close' | 'none', body?: string, failing?: string[] }}
 */
export function planSignal({ conclusion, jobs, sha, runUrl, openIssue }) {
  const failing = jobs.filter((job) => !PASSING_JOB.has(job.conclusion ?? '')).map((job) => `${job.name} (${job.conclusion ?? 'unfinished'})`);
  if (RED.has(conclusion)) {
    const body = [
      `The release tier failed on \`develop\` at ${sha}.`,
      '',
      `Run: ${runUrl}`,
      '',
      'Failing jobs:',
      ...(failing.length ? failing.map((name) => `- ${name}`) : ['- (none reported; see the run)']),
      '',
      'Fix it on `develop` with a normal PR before the next ship. This issue closes itself when a later develop push passes the release tier.'
    ].join('\n');
    return { action: openIssue ? 'comment' : 'open', body, failing };
  }
  if (conclusion === 'success' && failing.length === 0) {
    return openIssue ? { action: 'close', body: `The release tier passed on \`develop\` at ${sha}: ${runUrl}` } : { action: 'none' };
  }
  // Cancelled, skipped or otherwise inconclusive runs say nothing about develop's health.
  return { action: 'none' };
}

/** @param {string[]} args */
function realGh(args) {
  const run = spawnSync('gh', args, { encoding: 'utf8' });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`gh ${args[0]} ${args[1] ?? ''} failed: ${run.stderr.trim()}`);
  return run.stdout;
}

/**
 * Read the run's jobs and the open tracking issue, then apply the plan.
 * @param {Record<string, string | undefined>} env
 * @param {(args: string[]) => string} gh
 */
export function runSignal(env, gh = realGh) {
  const { REPO, RUN_ID, RUN_URL, HEAD_SHA, CONCLUSION } = env;
  if (!REPO || !RUN_ID || !RUN_URL || !HEAD_SHA || !CONCLUSION) throw new Error('REPO, RUN_ID, RUN_URL, HEAD_SHA and CONCLUSION are required');
  const jobs = JSON.parse(gh(['api', '-X', 'GET', `repos/${REPO}/actions/runs/${RUN_ID}/jobs`, '-f', 'filter=latest', '-f', 'per_page=100', '--jq', '[.jobs[] | {name, conclusion}]']));
  const issues = JSON.parse(gh(['issue', 'list', '--repo', REPO, '--state', 'open', '--limit', '200', '--json', 'number,title']));
  const openIssue = issues.find((issue) => issue.title === TRACKING_TITLE)?.number;
  const plan = planSignal({ conclusion: CONCLUSION, jobs, sha: HEAD_SHA, runUrl: RUN_URL, openIssue });
  if (plan.action === 'open') gh(['issue', 'create', '--repo', REPO, '--title', TRACKING_TITLE, '--body', plan.body]);
  else if (plan.action === 'comment') gh(['issue', 'comment', String(openIssue), '--repo', REPO, '--body', plan.body]);
  else if (plan.action === 'close') gh(['issue', 'close', String(openIssue), '--repo', REPO, '--comment', plan.body]);
  console.log(`develop release tier at ${HEAD_SHA}: ${CONCLUSION}; tracking issue: ${plan.action}${openIssue ? ` (issue ${openIssue})` : ''}.`);
  return plan;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) runSignal(process.env);
