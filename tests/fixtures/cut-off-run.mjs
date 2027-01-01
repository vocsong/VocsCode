/** A test run with the real app open and settled, for e2e.closing to cut off. */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron } from 'playwright-core';
import '../support/app-guard.mjs';

const dir = await mkdtemp(path.join(tmpdir(), 'vocs-cut-off-'));
await writeFile(path.join(dir, 'settings.json'), JSON.stringify({ folders: [], recentProjects: [], onboardingDone: true }));
const env = { ...process.env, VOCS_CODE_USER_DATA: dir, VOCS_CODE_UPDATER_DISABLE: '1' };
for (const key of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_RENDERER_URL']) delete env[key];
const app = await _electron.launch({
  executablePath: createRequire(import.meta.url)('electron'),
  args: [fileURLToPath(new URL('../../out/main/index.js', import.meta.url)), `--user-data-dir=${dir}`, ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : [])],
  env, timeout: 60_000
});
await (await app.firstWindow()).waitForSelector('.brand', { timeout: 60_000 });
// An app that still logs crashes on the lost pipe. One with nothing left to say is the one that stayed open.
await new Promise((resolve) => setTimeout(resolve, 8000));
console.log(JSON.stringify({ app: await app.evaluate(() => process.pid), dir }));
setInterval(() => undefined, 60_000);
