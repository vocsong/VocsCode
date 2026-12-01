// Acceptance-only side effects for matched calls on the shared fake gh.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();

module.exports = (args, reply) => {
  if (args[1] === 'merge') {
    const head = args[5];
    const base = git('rev-parse', 'origin/develop');
    assert.equal(git('merge-base', base, head), base, 'fixture only supports an unchanged PR base');
    const squash = git('commit-tree', `${head}^{tree}`, '-p', base, '-m', 'Squash offline PR');
    git('push', 'origin', `${squash}:refs/heads/develop`);
  }
  if (args[1] === 'view' && args[4]?.includes('mergeCommit')) {
    const oid = git('ls-remote', '--exit-code', 'origin', 'refs/heads/develop').split('\t')[0];
    return { ...reply, mergeCommit: { oid } };
  }
  return reply;
};
