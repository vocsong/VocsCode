// Entire process is untrusted by the host. Never add a signing key here.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';

const [mode, base, head, hash] = process.argv.slice(2);
const work = '/home/node/work';
const git = (...args) => execFileSync('git', args, {encoding:'utf8'}).trim();
const cli = '/opt/vstack/cli/vstack.mjs';
const check = (...args) => spawnSync(process.execPath, [cli,'verify','--workspace',work,...args], {encoding:'utf8',maxBuffer:16*1024*1024});
assert.equal(process.getuid(),1000);
assert.deepEqual(Object.keys(networkInterfaces()).filter(name => name !== 'lo'), []);
assert.equal(existsSync('/var/run/docker.sock'),false);
assert.equal(Object.keys(process.env).some(name => /^(GITHUB_|ACTIONS_|RUNNER_|GH_TOKEN|APPROVAL)/.test(name)),false);
assert.match(readFileSync('/proc/self/status','utf8'),/^CapEff:\s+0+$/m);
assert.match(readFileSync('/proc/self/status','utf8'),/^NoNewPrivs:\s+1$/m);
if (mode === 'smoke') {
  assert.throws(() => writeFileSync('/inputs/canary','mutated'), {code:'EROFS'});
  mkdirSync(work);
  process.chdir(work);
  git('init','-b','develop');
  const commit = () => {
    git('add','package.json');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','fixture');
    return git('rev-parse','HEAD');
  };
  writeFileSync('package.json','{}');
  const start = commit();
  for (const exit of [0,1]) {
    writeFileSync('package.json',JSON.stringify({scripts:{lint:`node -e "process.exit(${exit})"`}}));
    const result = check('--base',start,'--candidate',commit());
    const report = JSON.parse(result.stdout);
    assert.equal(report.checks.length,1);
    assert.equal(report.checks[0].status,exit ? 'FAIL' : 'PASS');
    assert.equal(result.status,exit);
  }
} else if (mode === 'verify') {
  git('clone','--no-checkout','-b','develop','/inputs/source.bundle',work);
  process.chdir(work);
  git('checkout','--detach',head);
  assert.equal(git('merge-base','origin/develop',head),base);
  // Start from the protected branch's offline dependency set. Never install from the PR.
  execFileSync('cp',['-R','/opt/base/node_modules',work]);
  const result = check('--base',base,'--candidate',head,'--policy-from-base','.vstack/policy.json',
    '--available','rust','--task','/inputs/task.json','--task-sha256',hash);
  process.exitCode = result.status ?? 1;
} else throw new Error('Unknown operation');
