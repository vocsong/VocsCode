/** The develop release-tier tracking issue: open on red, comment while red, close on green. */
import { describe, expect, it } from 'vitest';
import { TRACKING_TITLE, planSignal, runSignal } from '../scripts/develop-release-signal.mjs';

const env = {
  REPO: 'owner/repo',
  RUN_ID: '42',
  RUN_URL: 'https://github.com/owner/repo/actions/runs/42',
  HEAD_SHA: 'abc123',
  CONCLUSION: 'failure'
};

const jobs = [
  { name: 'typecheck · test · build (ubuntu)', conclusion: 'success' },
  { name: 'e2e, no provider credit (windows)', conclusion: 'failure' },
  { name: 'Windows packaged-app smoke (offline)', conclusion: 'skipped' },
  { name: 'Windows ownership and recovery (offline)', conclusion: 'success' }
];

/** A fake `gh` that answers the two reads and records every write. */
function fakeGh(openIssues: { number: number; title: string }[], runJobs = jobs) {
  const writes: string[][] = [];
  const gh = (args: string[]) => {
    if (args[0] === 'api') {
      expect(args).toContain('repos/owner/repo/actions/runs/42/jobs');
      return JSON.stringify(runJobs);
    }
    if (args[0] === 'issue' && args[1] === 'list') {
      expect(args).toEqual(expect.arrayContaining(['--state', 'open', '--repo', 'owner/repo']));
      return JSON.stringify(openIssues);
    }
    writes.push(args);
    return '';
  };
  return { gh, writes };
}

describe('develop release-tier signal', () => {
  it('opens one tracking issue naming the run, the failing job and the commit', () => {
    const { gh, writes } = fakeGh([{ number: 7, title: 'something else' }]);
    expect(runSignal(env, gh).action).toBe('open');
    expect(writes).toHaveLength(1);
    const [cmd, sub, ...rest] = writes[0];
    expect([cmd, sub]).toEqual(['issue', 'create']);
    expect(rest).toEqual(expect.arrayContaining(['--title', TRACKING_TITLE]));
    const body = rest[rest.indexOf('--body') + 1];
    expect(body).toContain(env.RUN_URL);
    expect(body).toContain('abc123');
    expect(body).toContain('- e2e, no provider credit (windows) (failure)');
    // Passing and skipped jobs are not listed as failing.
    expect(body).not.toContain('ubuntu');
    expect(body).not.toContain('packaged-app');
  });

  it('comments on the open tracking issue instead of opening a second one', () => {
    const { gh, writes } = fakeGh([{ number: 9, title: TRACKING_TITLE }]);
    expect(runSignal({ ...env, CONCLUSION: 'timed_out' }, gh).action).toBe('comment');
    expect(writes).toHaveLength(1);
    expect(writes[0].slice(0, 3)).toEqual(['issue', 'comment', '9']);
    expect(writes[0][writes[0].indexOf('--body') + 1]).toContain(env.RUN_URL);
  });

  it('closes the open tracking issue with a comment when a later develop run is green', () => {
    const green = jobs.map((job) => ({ ...job, conclusion: job.conclusion === 'failure' ? 'success' : job.conclusion }));
    const { gh, writes } = fakeGh([{ number: 9, title: TRACKING_TITLE }], green);
    expect(runSignal({ ...env, CONCLUSION: 'success' }, gh).action).toBe('close');
    expect(writes).toEqual([['issue', 'close', '9', '--repo', 'owner/repo', '--comment', expect.stringContaining(env.RUN_URL)]]);
  });

  it('writes nothing when develop is green and no issue is open', () => {
    const { gh, writes } = fakeGh([], jobs.map((job) => ({ ...job, conclusion: 'success' })));
    expect(runSignal({ ...env, CONCLUSION: 'success' }, gh).action).toBe('none');
    expect(writes).toEqual([]);
  });

  it.each(['cancelled', 'skipped', 'action_required', 'stale'])('leaves the issue alone for an inconclusive %s run', (conclusion) => {
    const { gh, writes } = fakeGh([{ number: 9, title: TRACKING_TITLE }]);
    expect(runSignal({ ...env, CONCLUSION: conclusion }, gh).action).toBe('none');
    expect(writes).toEqual([]);
  });

  it('does not close on a run marked success while a job did not pass', () => {
    expect(planSignal({ conclusion: 'success', jobs, sha: 's', runUrl: 'u', openIssue: 3 }).action).toBe('none');
  });

  it('refuses to run without the CI run metadata', () => {
    const { gh, writes } = fakeGh([]);
    expect(() => runSignal({ ...env, RUN_ID: undefined }, gh)).toThrow(/RUN_ID/);
    expect(writes).toEqual([]);
  });
});
