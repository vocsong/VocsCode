/**
 * A stand-in for the GitHub CLI over a bare repository: pull requests live in a JSON file and
 * merging one squashes it into the bare repository's base branch, as GitHub would.
 * argv: <state folder> then the gh arguments. The folder holds `origin.git` and `github.json`.
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const [dir, ...args] = process.argv.slice(2);
const file = path.join(dir, 'github.json');
const origin = path.join(dir, 'origin.git');
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const save = () => {
  fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(state));
  // Windows refuses to replace a file that somebody is reading right then.
  for (let tries = 50; ; tries--) {
    try { fs.renameSync(`${file}.${process.pid}`, file); return; } catch (error) { if (!tries || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
};
const git = (...argv) => execFileSync('git', argv, { encoding: 'utf8' }).trim();
const remote = (...argv) => git('--git-dir', origin, ...argv);
const option = (name) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const print = (value) => process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`);
const fail = (message) => { process.stderr.write(`${message}\n`); process.exit(1); };

/** A pull request with the head its branch has now, the way GitHub reports it. */
const view = (pr) => {
  const head = pr.state === 'OPEN' ? remote('rev-parse', `refs/heads/${pr.headRefName}`) : pr.headRefOid;
  return {
    comments: [], reviews: [], isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: '', additions: 3, deletions: 1, author: { login: 'octocat' }, labels: [],
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', ...(state.checking ? { status: 'IN_PROGRESS', conclusion: '' } : { status: 'COMPLETED', conclusion: 'SUCCESS' }) }], ...pr, baseRefOid: remote('rev-parse', `refs/heads/${pr.baseRefName}`), headRefOid: head
  };
};
const find = (ref) => state.prs.find((pr) => pr.url === ref || String(pr.number) === ref || pr.headRefName === ref);

const command = args.slice(0, 2).join(' ');
if (command === 'pr create') {
  const branch = option('--head') ?? git('branch', '--show-current');
  if (!remote('for-each-ref', `refs/heads/${branch}`)) fail(`${branch} is not on the remote; push it first`);
  const number = state.next++;
  const pr = { number, url: `https://github.com/${state.repo}/pull/${number}`, title: option('--title') ?? branch, body: option('--body') ?? '', state: 'OPEN', headRefName: branch, baseRefName: option('--base') ?? 'main' };
  state.prs.push(pr);
  save();
  print(pr.url);
} else if (command === 'pr view') {
  const pr = find(args[2]);
  if (pr) print(view(pr)); else fail('no pull requests found');
} else if (command === 'pr list') {
  const wanted = (option('--state') ?? 'open').toUpperCase();
  const head = option('--head');
  print(state.prs.filter((pr) => (wanted === 'ALL' || pr.state === wanted) && (!head || pr.headRefName === head)).map(view).reverse());
} else if (command === 'pr checks') {
  fail(`no required checks reported on the '${find(args[2])?.headRefName}' branch`);
} else if (command === 'issue list') {
  print(state.issues);
} else if (command === 'auth status') {
  print('Logged in to github.com account octocat (keyring)');
} else if (args[0] === 'api' && args.some((arg) => /\/pulls\/\d+\/comments$/.test(arg))) {
  print(find(/\/pulls\/(\d+)\/comments$/.exec(args.find((arg) => arg.endsWith('/comments')))[1])?.lineComments ?? []);
} else if (args[0] === 'api' && /^repos\/[^/]+\/[^/]+\/commits\//.test(args[1])) {
  print(remote('rev-parse', `refs/heads/${decodeURIComponent(args[1].split('/commits/')[1])}`));
} else if (args[0] === 'api' && /\/pulls\/\d+$/.test(args[1])) {
  print({ head: { sha: view(find(/\d+$/.exec(args[1])[0])).headRefOid } });
} else if (args[0] === 'api' && args[1].includes('/actions/workflows/ci.yml/runs?')) {
  print({ workflow_runs: state.matrix ? [{ id: 1, run_attempt: 1, status: 'completed', head_sha: /head_sha=(\w+)/.exec(args[1])[1], html_url: 'https://github.com/acme/desktop/actions/runs/1' }] : [] });
} else if (args[0] === 'api' && args[1].endsWith('/actions/runs/1/artifacts?name=test-matrix-1')) {
  print({ artifacts: [{ name: 'test-matrix-1', expired: false, size_in_bytes: 1000 }] });
} else if (command === 'run download') {
  fs.writeFileSync(path.join(option('--dir'), 'test-matrix.json'), JSON.stringify(state.matrix));
} else if (args[0] === 'api' && args.at(-1) === 'user') {
  print({ login: 'octocat', id: 1 });
} else if (args[0] === 'api' && args.includes('graphql')) {
  const { query, variables } = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!query.startsWith('mutation') && !variables.number) fail('The stand-in for gh does not answer that query');
  if (query.startsWith('mutation')) {
    const { pullRequestId, expectedHeadOid, commitHeadline, commitBody } = variables.input;
    const pr = state.prs.find((entry) => `PR_${entry.number}` === pullRequestId);
    if (view(pr).headRefOid !== expectedHeadOid) fail('Head branch was modified. Review and try the merge again.');
    const base = remote('rev-parse', `refs/heads/${pr.baseRefName}`);
    const tree = remote('merge-tree', '--write-tree', base, expectedHeadOid);
    const commit = remote('-c', 'user.name=octocat', '-c', 'user.email=octocat@example.invalid', 'commit-tree', tree, '-p', base, '-m', `${commitHeadline}\n\n${commitBody}`);
    remote('update-ref', `refs/heads/${pr.baseRefName}`, commit, base);
    Object.assign(pr, { state: 'MERGED', headRefOid: expectedHeadOid });
    save();
    print({ data: { mergePullRequest: { pullRequest: { id: pullRequestId, merged: true } } } });
  } else {
    const pr = view(state.prs.find((entry) => entry.number === variables.number));
    print({ data: { repository: { viewerPermission: 'WRITE', squashMergeAllowed: true, mergeCommitAllowed: true, pullRequest: {
      id: `PR_${pr.number}`, url: pr.url, state: pr.state, isDraft: pr.isDraft, isMergeQueueEnabled: false, headRefOid: pr.headRefOid, headRefName: pr.headRefName, baseRefName: pr.baseRefName,
      mergeable: pr.mergeable, mergeStateStatus: pr.mergeStateStatus, squashTitle: `${pr.title} (#${pr.number})`, squashBody: pr.body, mergeTitle: `Merge pull request #${pr.number}`, mergeBody: pr.title
    } } } });
  }
} else {
  fail(`The stand-in for gh does not know: ${args.join(' ')}`);
}
