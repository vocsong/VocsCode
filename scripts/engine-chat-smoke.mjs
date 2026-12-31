// Offline only. The real engine runs under a terminal against a scripted worker.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from '@lydell/node-pty';

const binary = resolve(process.argv[2]);
// Upper limits only, so a slow machine still passes. A helper that should be killed outlives them.
const WAIT_MS = 120_000, HANG_MS = 600_000;
const root = mkdtempSync(join(process.platform === 'win32' ? process.env.LOCALAPPDATA : tmpdir(), 'engine-chat-'));
const state = join(root, 'state'), workspace = join(root, 'workspace'), grant = join(root, 'owner.json');
const config = join(root, 'config.json'), worker = join(root, 'fixture.cjs'), audit = join(root, 'audit');
function terminal(extra, prompts, expectedExit = 0) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(binary, ['chat', '--state', state, '--workspace', workspace, '--grant-file', grant, '--config', config, ...extra],
      { cwd: root, cols: 240, rows: 60, env: { ...process.env } });
    let buffer = '', output = '', pending = false;
    const timer = setTimeout(() => { child.kill(); reject(new Error(`Chat timeout: ${output}`)); }, WAIT_MS);
    child.onData((chunk) => {
      output += chunk;
      buffer = (buffer + chunk).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
      if (!pending && buffer.includes('/quit exits.')) {
        buffer = '';
        const text = prompts.shift();
        pending = !!text;
        child.write(text ? `${text}\r/send\r` : '/quit\r');
      } else if (pending) {
        const match = buffer.match(/Type ([a-f0-9]{8}) to confirm this turn:/);
        if (match) { pending = false; buffer = ''; child.write(`${match[1]}\r`); }
      }
    });
    child.onExit(({exitCode}) => {
      clearTimeout(timer);
      // ConPTY retains a pipe after the child exit notification.
      if (process.platform === 'win32') child.kill();
      if (exitCode !== expectedExit) reject(new Error(`Chat exit ${exitCode}: ${output}`));
      else resolveRun(output);
    });
  });
}
try {
  mkdirSync(workspace);
  writeFileSync(grant, execFileSync(binary, ['init','--state',state,'--workspace',workspace]), {mode:0o600});
  writeFileSync(worker, `
const emit = frame => console.log(JSON.stringify({v:1,...frame}));
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const msg = JSON.parse(line);
  if (msg.type === 'start') emit({type:'ready',adapter:{id:'claude-code',runtime:'sdk'},versions:{worker:'fixture',node:process.version,harness:null}});
  if (msg.type === 'turn') {
    require('node:fs').appendFileSync(${JSON.stringify(audit)}, msg.input.text+'\\n');
    if (msg.input.text === 'lose-stream') {
      // Crash only once the child is running. Bound its life even if containment breaks.
      const child = require('node:child_process').spawn(process.execPath,
        ['-e', 'console.log(process.pid); setTimeout(() => {}, ${HANG_MS})'], {stdio:['ignore','pipe','ignore']});
      child.stdout.once('data', () => {
        require('node:fs').writeFileSync(${JSON.stringify(join(root,'descendant.pid'))}, String(child.pid));
        process.exit(1);
      });
      return;
    }
    if (msg.input.text === 'known-failure') {
      emit({type:'turn.finished',attempt_id:msg.attempt_id,outcome:'failed',reason:'fixture'});
      return;
    }
    emit({type:'event',event:{type:'status',status:'idle'}});
    emit({type:'turn.finished',attempt_id:msg.attempt_id,outcome:'completed',reason:null});
  }
});`);
  const bundled = process.argv[3] && resolve(process.argv[3]);
  const cli = join(root,'cli.js');
  writeFileSync(cli, readFileSync(new URL('../tests/fixtures/engine-claude/cli.cjs',import.meta.url)), {mode:0o700});
  writeFileSync(config, JSON.stringify({worker:{program:process.execPath,args:[bundled ?? worker],env:{SystemRoot:process.env.SystemRoot,HOME:root,USERPROFILE:root,TEMP:root,TMP:root}},resources:root,
    harness:{id:'claude-code',runtime:'sdk',sdk:cli,profile:root,model:{provider:'claude-code',model:'fixture'}}}));
  const output = await terminal([], ['hello', 'follow-up']);
  const id = output.match(/s_[a-f0-9]+/)?.[0];
  assert.ok(id, output);
  const reopened = await terminal(['--session-id', id], []);
  assert.match(reopened, /History only/);
  assert.match(reopened, /attempt.finished/);
  if (bundled) {
    assert.match(reopened, /fixture-reply: follow-up/);
    assert.match(reopened, /inert.*u001b.*probe/);
    assert.doesNotMatch(reopened, /inert\x1b\]0;probe/);
  }
  assert.equal(readFileSync(audit, 'utf8'), 'hello\nfollow-up\n');
  const original = readFileSync(config, 'utf8');
  const blocked = JSON.parse(original);
  assert.throws(() => execFileSync(binary, ['serve','--state',state,'--config',config], {stdio:'pipe',timeout:WAIT_MS}),
    error => error.status === 2 && /subscription routes require foreground chat/.test(error.stderr));
  blocked.harness.model.provider = 'antigravity';
  writeFileSync(config, JSON.stringify(blocked));
  assert.match(await terminal([], [], 2), /chat model provider mismatch/);
  blocked.harness.id = blocked.harness.model.provider = 'antigravity';
  blocked.harness.runtime = 'cli';
  blocked.worker.env.GEMINI_API_KEY = 'synthetic-override';
  writeFileSync(config, JSON.stringify(blocked));
  const refusal = await terminal([], ['must not send'], 3);
  assert.match(refusal, /Antigravity ACP: disabling all tools is not verified/);
  assert.doesNotMatch(refusal, /Session |Enter text|synthetic-override/);
  assert.equal(readFileSync(audit, 'utf8'), 'hello\nfollow-up\n');
  const scripted = JSON.parse(original);
  scripted.worker.args = [worker];
  writeFileSync(config, JSON.stringify(scripted));
  const occupied = join(workspace, 'occupied');
  writeFileSync(occupied, 'fixture');
  assert.match(await terminal([], [], 2), /empty disposable workspace/);
  rmSync(occupied);
  const slash = await terminal([], ['  /help'], 2);
  assert.match(slash, /slash commands are unavailable/);
  assert.doesNotMatch(slash, /to confirm this turn/);
  const failed = await terminal([], ['known-failure'], 3);
  assert.match(failed, /previous turn failed or was cancelled/);
  const lost = await terminal([], ['lose-stream'], 3);
  const pid = Number(readFileSync(join(root, 'descendant.pid'), 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  try {
    process.kill(pid, 0);
    // An unreaped Linux orphan can still exist, but must not be running.
    assert.equal(process.platform, 'linux', 'worker left a live child');
    assert.match(readFileSync(`/proc/${pid}/stat`, 'utf8'), /\) Z /);
  } catch (error) {
    if (error.code !== 'ESRCH' && error.code !== 'ENOENT') throw error;
  }
  const lostId = lost.match(/s_[a-f0-9]+/)?.[0];
  assert.ok(lostId, lost);
  const fenced = await terminal(['--session-id', lostId], ['must not retry'], 3);
  assert.match(fenced, /previous turn or writer unresolved/);
  assert.doesNotMatch(fenced, /Enter text|attempt.finished/);
  assert.equal(readFileSync(audit, 'utf8'), 'hello\nfollow-up\nknown-failure\nlose-stream\n');
  console.log('PASS: confirmed turns, history, route and workspace refusals, failure and lost-stream fencing');
} finally { rmSync(root, {recursive:true,force:true,maxRetries:5}); }
