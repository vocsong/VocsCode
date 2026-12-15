// This must run even after npm ci has removed every dependency.
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const state = '.vocs-update';
const backup = state + '/previous';
const retired = state + '/retired';
// Kernel ownership survives simultaneous retries and vanishes on process exit.
// No protocol or data is served. A port collision fails closed.
process.chdir(realpathSync.native(process.cwd()));
const key = createHash('sha256').update(process.cwd().toLowerCase()).digest();
const lock = createServer(socket => socket.destroy());
const outputs = ['node_modules', 'out', 'relay/public/dashboard'];
const npm = process.env.npm_execpath;

function run(program, args) {
  const result = spawnSync(program, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('Failed: ' + args.slice(program === process.execPath ? 1 : 0).join(' '));
}

function claim() {
  const marker = state + '/v1';
  if (!existsSync(state)) {
    mkdirSync(state);
    writeFileSync(marker, 'vocs-code updater');
  }
  if (readFileSync(marker, 'utf8') !== 'vocs-code updater') throw new Error('Unknown update directory');
}

// Match the checkout, never all Electron/Node apps. No forced termination.
async function waitForExit() {
  if (process.platform !== 'win32') return;
  const check = String.raw`
    $ErrorActionPreference='Stop'
    $root = Join-Path (Get-Location).Path 'node_modules\'
    Get-Process -Name electron,node -ErrorAction SilentlyContinue | ForEach-Object {
      $p = $_
      if ($p.Path -eq ($root + 'electron\dist\electron.exe')) { $p.Id }
      elseif ($p.Name -eq 'node') {
        try {
          foreach ($m in $p.Modules) {
            if ($m.FileName.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) { $p.Id; break }
          }
        } catch { if (!$p.HasExited) { Write-Warning "Cannot inspect PID $($p.Id)" -WarningAction SilentlyContinue } }
      }
    }
  `;
  const deadline = Date.now() + 120_000;
  let announced = false;
  for (;;) {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    if (result.status !== 0) throw new Error('Cannot check Windows locks: ' + (result.error ?? result.stderr));
    const owners = result.stdout.trim().split(/\s+/).filter(Boolean);
    if (!owners.length) return;
    if (!announced) console.log('Close Vocs Code and its preview in this checkout. Waiting up to 2 minutes. PIDs:', owners.join(', '));
    announced = true;
    if (Date.now() >= deadline) throw new Error('Files still in use. Close the listed processes and retry npm run update.');
    await sleep(1500);
  }
}

async function move(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 5) throw error;
      await sleep(250 * (attempt + 1));
    }
  }
}

async function restore() {
  if (!existsSync(backup)) return;
  mkdirSync(backup + '/failed/relay/public', { recursive: true });
  console.log('Restoring previous dependencies and build outputs…');
  for (const item of outputs) {
    const saved = backup + '/' + item;
    if (!existsSync(saved)) continue;
    if (existsSync(item)) await move(item, backup + '/failed/' + item);
    await move(saved, item);
  }
  await move(backup, retired);
}

function clean() {
  rmSync(retired, { recursive: true, force: true, maxRetries: 3 });
}

async function update() {
  if (!npm) throw new Error('Use npm run update from the checkout.');
  await waitForExit();
  clean();
  await restore();
  clean();
  run('git', ['pull', '--ff-only']);
  await waitForExit();
  mkdirSync(backup);
  try {
    mkdirSync(backup + '/relay/public', { recursive: true });
    for (const item of outputs) {
      if (existsSync(item)) await move(item, backup + '/' + item);
    }
    run(process.execPath, [npm, 'ci', '--include=dev']);
    if (!process.env.ELECTRON_EXEC_PATH) {
      run(process.execPath, ['-e', "require('electron')"]);
    }
    run(process.execPath, [npm, 'run', 'build']);
    await move(backup, retired);
  } catch (error) {
    await restore();
    throw error;
  }
  try {
    clean();
  } catch (error) {
    console.warn('Updated. Will retry cleanup next time:', error.message);
  }
}

try {
  lock.listen({ host: '127.0.0.1', port: 20000 + key.readUInt16LE() % 20000, exclusive: true });
  await once(lock, 'listening');
  try {
    claim();
    await update();
    run(process.execPath, [npm, 'start']);
  } finally {
    lock.close();
  }
} catch (error) {
  console.error('Update stopped:', error.code === 'EADDRINUSE'
    ? 'Another update or preview is active. Close it before retrying.' : error.message);
  process.exitCode = 1;
}
