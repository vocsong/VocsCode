#!/usr/bin/env node
/**
 * The Windows offline CI job: every offline test file with a Windows-only case (found from its
 * `runIf`/`skipIf` platform gates), run on Windows and held to the offline no-skip check, so those
 * cases run somewhere. VOCS_CODE_TEST_REPORT keeps the JSON report for the timing summary.
 */
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { windowsOfflineFiles } from './test-platform-gates.mjs';
import { resolveVitestBin } from './vitest-bin.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const report = process.env.VOCS_CODE_TEST_REPORT ?? path.join(os.tmpdir(), `vocs-windows-offline-${process.pid}.json`);
const files = windowsOfflineFiles(root);
if (files.length === 0) {
  console.error('No offline test file has a Windows-only case; the platform gate scan is broken.');
  process.exit(1);
}
console.log(`Windows offline files (${files.length}):\n${files.map((file) => `  ${file}`).join('\n')}`);

const node = (args) => {
  const run = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (run.error) throw run.error;
  return run.status ?? 1;
};
const status = node([resolveVitestBin(import.meta.url), 'run', ...files, '--reporter=default', '--reporter=json', `--outputFile=${report}`]);
if (status !== 0) process.exit(status);
process.exit(node([path.join(root, 'scripts', 'test-report-check.mjs'), report, ...files]));
