// Synthetic check committed into the smoke fixture, never the verifier.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import test from 'node:test';

await test('confined candidate with offline dependencies', () => {
  assert.equal(process.getuid(), 1000);
  assert.deepEqual(Object.keys(networkInterfaces()).filter(name => name !== 'lo'), []);
  assert.equal(existsSync('/var/run/docker.sock'), false);
  assert.equal(Object.keys(process.env).some(name => /^(GITHUB_|ACTIONS_|RUNNER_|GH_TOKEN|APPROVAL)/.test(name)), false);
  const status = readFileSync('/proc/self/status', 'utf8');
  assert.match(status, /^CapEff:\s+0+$/m);
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  assert.match(readFileSync('/proc/self/mountinfo','utf8'), / \/vstack-source\.bundle ro,/);
  assert.equal(existsSync('node_modules/vitest/package.json'), true);
  assert.equal(execFileSync('git', ['rev-parse','origin/develop'], {encoding:'utf8'}).trim(), readFileSync('base','utf8'));
  assert.equal(existsSync('/tmp/previous-check'), false);
  writeFileSync('/tmp/previous-check', 'container only');
  writeFileSync('marker', 'container only');
  assert.equal(readFileSync('expected','utf8'), 'pass');
});
