// Host side. No checkout, installation, script execution or report parsing from the PR.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repository = 'vocsong/VocsCode';
const image = 'vocscode-checks:pilot';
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

function args(dir) {
  if (dir.includes(',')) throw new Error('Invalid input directory');
  return ['run','--rm','--init','--network=none','--cap-drop=ALL','--security-opt=no-new-privileges',
    '--user=1000:1000','--pids-limit=512','--memory=8g','--cpus=2',
    `--mount=type=bind,src=${dir},dst=/inputs,readonly`,image];
}

function run(dir, command) {
  // No inherited GitHub file commands, credentials, Docker socket or shared caches.
  // Never write container output to the Actions command channel or trust it as evidence.
  // Ignore client proxy defaults, which can inject credentials even with no network.
  const config = mkdtempSync(join(tmpdir(), 'vstack-docker-'));
  try {
    const env = {PATH:process.env.PATH, DOCKER_CONFIG:config};
    if (command[0] === 'smoke') env.RUNNER_CANARY = randomUUID();
    const result = spawnSync('docker', [...args(dir), ...command], {stdio:'ignore',env});
    if (result.error || result.signal || result.status !== 0) {
      throw new Error(`Isolated ${command[0]} failed or blocked (exit ${result.status ?? 'unknown'})`);
    }
  } finally { rmSync(config, {recursive:true,force:true}); }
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

async function verify(dir) {
  const {base,head,task,hash} = await resolveRequest();
  const git = (...argv) => execFileSync('git',argv,{cwd:dir,env:{PATH:process.env.PATH,GIT_TERMINAL_PROMPT:'0'},stdio:['ignore','pipe','pipe'],encoding:'utf8'}).trim();
  // Fetch public objects without a credential. No host checkout of the candidate.
  git('init','--bare','source.git');
  const source = (...argv) => git('--git-dir=source.git',...argv);
  source('fetch','--no-tags',`https://github.com/${repository}.git`,'refs/heads/develop:refs/heads/develop',`refs/pull/${process.env.PR_NUMBER}/head:refs/heads/candidate`);
  if (source('rev-parse','refs/heads/develop') !== base || source('rev-parse','refs/heads/candidate') !== head ||
      source('merge-base',base,head) !== base) throw new Error('Rebase and refresh the approval before verification');
  source('diff','--quiet',base,head,'--','package.json','package-lock.json','.npmrc','engine/Cargo.lock','engine/rust-toolchain.toml');
  source('bundle','create',join(dir,'source.bundle'),'refs/heads/develop','refs/heads/candidate');
  rmSync(join(dir,'source.git'),{recursive:true});
  chmodSync(join(dir,'source.bundle'),0o644);
  writeFileSync(join(dir,'task.json'),task,{mode:0o644});
  console.log(`Advisory only: base ${base}, head ${head}, task SHA-256 ${hash}`);
  run(dir,['verify',base,head,hash]);
  await resolveRequest();
  console.log('Unsigned check process exited successfully. This is not a merge decision.');
}

const mode = process.argv[2];
if (mode === 'inspect') {
  const {base,head} = pins(JSON.parse(readFileSync(0,'utf8')));
  console.log(JSON.stringify({base,head,args:args('/fixture')}));
} else {
  const dir = mkdtempSync(join(tmpdir(),'vstack-input-'));
  try {
    chmodSync(dir,0o755);
    if (mode === 'smoke') {
      writeFileSync(join(dir,'canary'), 'unchanged', {mode:0o666});
      chmodSync(join(dir,'canary'),0o666);
      run(dir,['smoke']);
      if (readFileSync(join(dir,'canary'),'utf8') !== 'unchanged') throw new Error('Host input changed');
      console.log('Isolation smoke passed. No signing keys used.');
    } else if (mode === 'verify') await verify(dir);
    else throw new Error('Unknown controller operation');
  } finally { rmSync(dir,{recursive:true,force:true}); }
}
