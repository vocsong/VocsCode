#!/usr/bin/env node
/** Replay registered formal suites with their CI seeds on any shell. Pass exact suite paths (optional Vitest flags after `--`). */
import { spawnSync } from 'node:child_process';
import { resolveVitestBin } from './vitest-bin.mjs';

const rawArgs = process.argv.slice(2);
const sep = rawArgs.indexOf('--');
const files = sep === -1 ? rawArgs : rawArgs.slice(0, sep);
const extraArgs = sep === -1 ? [] : rawArgs.slice(sep + 1);
if (!files.length || files.some((file) => !/^tests\/(?:formal-[\w-]+|session-stop)\.test\.ts$/.test(file))) {
  console.error('Usage: node scripts/test-formal.mjs tests/formal-<area>.test.ts [other formal suite paths] [-- <vitest args>]');
  process.exit(2);
}
const result = spawnSync(process.execPath, [resolveVitestBin(), 'run', ...files, ...extraArgs], {
  env: { ...process.env, CI: '1' },
  stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
