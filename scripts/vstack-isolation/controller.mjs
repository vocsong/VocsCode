// Key-free host controller. Candidate files are data, never the CLI or host scripts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { imageId, isolatedLaunch } from '../../node_modules/vstack/src/isolation.mjs';

const repository = 'vocsong/VocsCode';
const cli = resolve(import.meta.dirname, '../../node_modules/vstack/cli/vstack.mjs');
const digest = text => createHash('sha256').update(text).digest('hex');
const validNumber = value => typeof value === 'string' && /^[1-9][0-9]{0,8}$/.test(value);
function pins({ ref, sha, number, pr, approval }) {
  if (!validNumber(number) || ref !== 'refs/heads/develop' || pr?.state !== 'open' ||
      pr.number !== Number(number) || pr.base?.repo?.full_name !== repository || pr.base.ref !== 'develop' ||
      pr.base.sha !== sha || !/^[a-f0-9]{40}$/.test(sha) || !/^[a-f0-9]{40}$/.test(pr.head?.sha) ||
      approval?.number !== pr.number || approval.base !== sha || approval.head !== pr.head.sha ||
      approval.task?.version !== 2 || !approval.task.id) throw new Error('No matching protected approval');
  const task = JSON.stringify(approval.task);
  return { base: sha, head: pr.head.sha, task, hash: digest(task) };
}

async function resolveRequest() {
  const number = process.env.PR_NUMBER;
  if (!validNumber(number)) throw new Error('Invalid PR number');
  const response = await fetch(`https://api.github.com/repos/${repository}/pulls/${number}`, {
    redirect:'error', headers:{Authorization:`Bearer ${process.env.GH_TOKEN}`}
  });
  if (!response.ok) throw new Error(`PR lookup failed (${response.status})`);
  return pins({ref:process.env.GITHUB_REF,sha:process.env.GITHUB_SHA,number,pr:await response.json(),approval:JSON.parse(process.env.APPROVAL || 'null')});
}

function args(dir, {base,head,hash}, image) {
  if (!imageId(image)) throw new Error('Missing or invalid check image ID');
  return [cli,'verify','--workspace',join(dir,'work'),'--base',base,'--candidate',head,
    '--policy-from-base','.vstack/policy.json','--available','rust',
    '--task',join(dir,'task.json'),'--task-sha256',hash,'--isolation-image',image];
}

function run(dir, request, image, expectFailure = false) {
  const {task} = request;
  writeFileSync(join(dir,'task.json'),task,{mode:0o600});
  // Keep GitHub tokens, file commands and raw check output out of the child/Actions channel.
  const env = {PATH:process.env.PATH, HOME:dir, GIT_CONFIG_NOSYSTEM:'1'};
  if (mode === 'smoke') env.RUNNER_CANARY = randomUUID();
  const result = spawnSync(process.execPath,args(dir,request,image),{
    cwd:dir, env, encoding:'utf8', maxBuffer:16*1024*1024
  });
  if (result.error || result.signal || result.status !== (expectFailure ? 1 : 0)) {
    throw new Error(`Isolated verification failed or blocked (exit ${result.status ?? 'unknown'})`);
  }
  let report;
  try { report = JSON.parse(result.stdout); } catch { throw new Error('Invalid verifier output'); }
  validate(report,request,image,expectFailure);
  return report;
}

function validate(report, {base,head,hash}, image, expectFailure = false) {
  const expected = expectFailure ? 'FAIL' : 'PASS';
  if (report?.schemaVersion !== 2 || report.runtime?.isolationImage !== image ||
      report.binding?.base !== base || report.binding.candidate !== head || report.binding.taskSha256 !== hash ||
      report.profile !== 'project' || report.policySource?.mode !== 'base' || report.policySource.path !== '.vstack/policy.json' ||
      report.outcome !== expected || !Array.isArray(report.checks) || !report.checks.length ||
      report.checks.some(check => check.status !== expected)) {
    throw new Error('Unexpected verifier result or binding');
  }
}

function gitIn(dir) {
  const env = {PATH:process.env.PATH, HOME:dir, GIT_CONFIG_NOSYSTEM:'1', GIT_TERMINAL_PROMPT:'0'};
  return (...argv) => {
    const result = spawnSync('git',['-c','core.hooksPath=/dev/null',...argv],{
      cwd:dir,env,encoding:'utf8',stdio:['ignore','pipe','ignore']
    });
    if (result.status !== 0) throw new Error(`Git ${argv[0] === '-C' ? argv[2] : argv[0]} failed in temporary workspace`);
    return result.stdout.trim();
  };
}

async function verify(dir, image) {
  const request = await resolveRequest();
  const {base,head,hash} = request;
  const git = gitIn(dir);
  git('init','work');
  const source = (...argv) => git('-C','work',...argv);
  source('fetch','--no-tags',`https://github.com/${repository}.git`,'refs/heads/develop:refs/remotes/origin/develop',`refs/pull/${process.env.PR_NUMBER}/head:refs/remotes/origin/candidate`);
  if (source('rev-parse','refs/remotes/origin/develop') !== base || source('rev-parse','refs/remotes/origin/candidate') !== head ||
      source('merge-base',base,head) !== base) throw new Error('Rebase and refresh the approval before verification');
  source('diff','--quiet',base,head,'--','package.json','package-lock.json','.npmrc','engine/Cargo.lock','engine/rust-toolchain.toml');
  // vstack requires a clean detached worktree. No installs, submodules or hooks here.
  source('checkout','--detach',head);
  console.log(`Advisory only: base ${base}, head ${head}, task SHA-256 ${hash}, image ${image}`);
  run(dir,request,image);
  const current = await resolveRequest();
  if (current.head !== head || current.base !== base || current.hash !== hash) throw new Error('Approval changed');
  console.log('Unsigned checks passed. This is not a merge decision.');
}

function smoke(dir, image) {
  const work = join(dir,'work');
  mkdirSync(work);
  const git = gitIn(work);
  git('init','-b','develop');
  const commit = () => {
    git('add','.');
    git('-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','fixture');
    return git('rev-parse','HEAD');
  };
  mkdirSync(join(work,'.vstack'));
  const check = {id:'probe', kinds:['unit'], level:'V0', source:'run', timeoutMs:60000, report:'junit',
    argv:['node','--test','--test-reporter=junit','--test-reporter-destination={report}','inside.mjs']};
  writeFileSync(join(work,'.vstack/policy.json'),JSON.stringify({version:2,protected:[],rules:[],keys:[],
    fallback:{id:'fallback',level:'V0',require:[]},checks:[check]}));
  const task = JSON.stringify({version:2,id:'smoke',implementer:{id:'fixture',family:'fixture'},level:'V0',
    scope:{include:['**']},criteria:[{id:'check',description:'Exercise isolation',checks:['probe']}]});
  const base = commit();
  copyFileSync(join(import.meta.dirname,'inside.mjs'),join(work,'inside.mjs'));
  writeFileSync(join(work,'base'),base);
  for (const expected of ['fail','pass']) {
    writeFileSync(join(work,'expected'),expected);
    const failed = expected === 'fail';
    const request = {base,head:commit(),task,hash:digest(task)};
    const report = run(dir,request,image,failed);
    if (failed) assert.throws(() => validate(report,request,image));
    else {
      assert.throws(() => validate(report,{...request,head:base},image));
      assert.throws(() => validate(report,{...request,hash:digest('other')},image));
      assert.throws(() => validate(report,request,'sha256:' + digest('other')));
      assert.throws(() => validate({...report,checks:[]},request,image));
    }
    assert.equal(report.checks.length,1);
    assert.equal(report.checks[0].status,failed ? 'FAIL' : 'PASS');
    assert.equal(report.checks[0].counts?.[expected],1);
    assert.equal(existsSync(join(work,'marker')),false);
  }
  console.log('Isolation smoke passed. No signing keys used.');
}

const [mode, image] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(),'vstack-input-'));
try {
  if (mode === 'inspect') {
    const input = JSON.parse(readFileSync(0,'utf8'));
    const request = pins(input);
    const {base,head} = request;
    const launch = isolatedLaunch({isolationImage:input.image,bundle:join(dir,'source.bundle'),
      base,candidate:head,argv:['node','fixture.mjs']});
    console.log(JSON.stringify({base,head,args:args(dir,request,input.image),launch:launch.args}));
  } else if (mode === 'smoke') smoke(dir,image);
  else if (mode === 'verify') await verify(dir,image);
  else throw new Error('Unknown controller operation');
} finally { rmSync(dir,{recursive:true,force:true}); }
