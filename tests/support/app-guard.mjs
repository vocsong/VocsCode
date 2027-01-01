/**
 * Ends the apps a test process leaves behind, however that process went: cut off by a time limit, or
 * ended by Vitest, which on Windows kills its workers before Playwright can clean up. An app that lost
 * its test and has nothing to log would otherwise stay open for good and hold its checkout's folder.
 *
 * Every launch gets an argument only this process uses. A helper outside this process tree waits until
 * the process is gone, then ends what still carries that argument (fixtures/end-leftover-apps.mjs).
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';

const mark = `--vocs-test-run=${randomUUID()}`;
const launch = _electron.launch.bind(_electron);
let helper;

function startHelper() {
  // Nothing is written to the fourth one: it closes when this process ends, whatever ended it. Node would
  // close the first as soon as the child it started has handed over.
  helper = spawn(process.execPath, [fileURLToPath(new URL('../fixtures/end-leftover-apps.mjs', import.meta.url))], {
    cwd: tmpdir(), env: { ...process.env, VOCS_TEST_RUN_MARK: mark }, stdio: ['ignore', 'ignore', 'ignore', 'pipe'], windowsHide: true
  });
  helper.on('error', (error) => console.error(`No leftover app will be ended after this run: ${error.message}`));
  helper.stdio[3].on('error', () => undefined);
  helper.stdio[3].unref();
  helper.unref();
}

_electron.launch = (options = {}) => {
  if (!helper) startHelper();
  return launch({ ...options, args: [...(options.args ?? []), mark] });
};
