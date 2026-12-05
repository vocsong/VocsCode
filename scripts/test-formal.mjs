#!/usr/bin/env node
/** Replay registered formal suites with their CI seeds on any shell. Pass exact suite paths. */
import { spawnSync } from 'node:child_process';
import { resolveVitestBin } from './vitest-bin.mjs';

const files = process.argv.slice(2);
if (!files.length || files.some((file) => !/^tests\/(?:formal-[\w-]+|session-stop)\.test\.ts$/.test(file))) {
  console.error('Usage: node scripts/test-formal.mjs tests/formal-<area>.test.ts [other formal suite paths]');
  process.exit(2);
}
const result = spawnSync(process.execPath, [resolveVitestBin(), 'run', ...files], {
  env: { ...process.env, CI: '1' },
  stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
