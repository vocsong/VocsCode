// Run in a linked worktree with VOCS_BUILDER_STATUS: node builder.mjs <mode> <proof.json> <gate>.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const [mode, proof, gate] = process.argv.slice(2);
const statusFile = process.env.VOCS_BUILDER_STATUS;
function atomicJson(file, value) {
  const temp = `${file}.builder-tmp`;
  writeFileSync(temp, JSON.stringify(value));
  renameSync(temp, file);
}
function settle(status, summary) {
  const record = JSON.parse(readFileSync(statusFile, 'utf8'));
  atomicJson(statusFile, { ...record, status, endedAt: new Date().toISOString(), summary });
}
async function waitForGate() {
  const deadline = Date.now() + 20_000;
  while (!existsSync(gate)) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for fixture gate');
    await sleep(30);
  }
}

try {
  if (mode !== 'interrupt') await waitForGate();
  // A draft passes the feature check but fails the stricter extra check.
  writeFileSync('feature.txt', mode === 'interrupt' || mode === 'fail' ? 'candidate draft\n' : 'candidate\n');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
  git('add', 'feature.txt');
  git('commit', '-m', 'Scripted feature change');
  const ids = mode === 'happy' || mode === 'fail' ? ['extra', 'feature', 'stable'] : mode === 'resume' ? [] : ['feature', 'stable'];
  const entries = ids.map((criterion) => {
    const input = criterion === 'stable' ? 'stable.txt' : 'feature.txt';
    const sha256 = createHash('sha256').update(readFileSync(input)).digest('hex');
    const result = spawnSync(process.execPath, ['scripts/acceptance-check.mjs', criterion], { encoding: 'utf8', windowsHide: true });
    if (result.error) throw result.error;
    const log = `${proof}.${criterion}.log`;
    writeFileSync(log, result.stdout + result.stderr);
    return { criterion, required: true, check: `node scripts/acceptance-check.mjs ${criterion}`,
      inputs: [{ id: `file:${input}`, sha256 }], status: result.status === 0 ? 'PASS' : 'FAIL', evidenceRefs: [log] };
  });
  atomicJson(proof, { head: git('rev-parse', 'HEAD'), entries });
  if (mode === 'interrupt') await waitForGate(); // The Lead stops this attempt after partial proof is durable.
  settle('done', 'Scripted proof written');
} catch (error) {
  console.error(error);
  settle('failed', 'Scripted Builder failed');
  process.exitCode = 1;
}
