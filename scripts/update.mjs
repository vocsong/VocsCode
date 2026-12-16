// This must run even after npm ci has removed every dependency.
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { fork, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const state = '.vocs-update';
const backup = state + '/previous';
const retired = state + '/retired';
// Serialize retries even when the checkout is reached via a junction.
process.chdir(realpathSync.native(process.cwd()));
const key = createHash('sha256').update(process.cwd().toLowerCase()).digest();
const lock = createServer(socket => socket.destroy());
const outputs = ['node_modules', 'out', 'relay/public/dashboard'];
const npm = process.env.npm_execpath;

// A killed updater releases its lock, but npm can still be writing. Publish
// the command supervisor's PID before allowing it to start any work. It waits
// for the command even if its IPC connection to the updater disappears.
const writer = state + '/writer';
function checkWriter() {
  if (!existsSync(writer)) return;
  const pid = Number(readFileSync(writer, 'utf8'));
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid update writer record');
  try {
    process.kill(pid, 0); // Liveness probe only. Never signal a previous writer.
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    rmSync(writer);
    return;
  }
  throw new Error(`Another update or preview is still running (PID ${pid}). Retry after it exits.`);
}

async function run(program, args) {
  // Otherwise Windows can terminate the supervisor with its parent while
  // leaving the synchronously spawned command alive.
  const child = fork(import.meta.filename, ['--writer'], { detached: true, windowsHide: true });
  const exited = once(child, 'exit');
  try {
    await once(child, 'spawn');
    writeFileSync(writer + '.tmp', String(child.pid));
    renameSync(writer + '.tmp', writer);
    child.send({ program, args });
  } finally {
    if (child.connected) child.disconnect();
  }
  const [status] = await exited;
  rmSync(writer);
  if (status !== 0) throw new Error('Failed: ' + args.slice(program === process.execPath ? 1 : 0).join(' '));
}

function claim() {
  const marker = state + '/v1';
  if (!existsSync(state)) {
    mkdirSync(state);
    writeFileSync(marker, 'vocs-code updater');
  }
  if (readFileSync(marker, 'utf8') !== 'vocs-code updater') throw new Error('Unknown update directory');
}

// Match checkout-local executables and Node native modules, including those
// resolved through a node_modules junction. Never terminate process owners.
async function waitForExit() {
  if (process.platform !== 'win32') return;
  const check = String.raw`
    $ErrorActionPreference='Stop'
    $root = Join-Path (Get-Location).Path 'node_modules\'
    $resolved = $env:VOCS_UPDATE_MODULES + '\'
    $comparison = [StringComparison]::OrdinalIgnoreCase
    Get-Process | ForEach-Object {
      $p = $_
      $exe = $p.Path
      if ($exe -and ($exe.StartsWith($root, $comparison) -or $exe.StartsWith($resolved, $comparison))) {
        $p.Id
      } elseif ($p.Name -eq 'node') {
        try {
          foreach ($m in $p.Modules) {
            if ($m.FileName.StartsWith($root, $comparison) -or $m.FileName.StartsWith($resolved, $comparison)) {
              $p.Id; break
            }
          }
        } catch { if (!$p.HasExited) { Write-Warning "Cannot inspect PID $($p.Id)" -WarningAction SilentlyContinue } }
      }
    }
  `;
  const deadline = Date.now() + 120_000;
  let announced = false;
  for (;;) {
    if (!existsSync('node_modules')) return;
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], {
      env: { ...process.env, VOCS_UPDATE_MODULES: realpathSync.native('node_modules') },
      encoding: 'utf8', windowsHide: true, timeout: 15_000,
    });
    if (result.status !== 0) throw new Error('Cannot check Windows locks: ' + (result.error ?? result.stderr));
    const owners = result.stdout.trim().split(/\s+/).filter(Boolean);
    if (!owners.length) return;
    if (!announced) console.log('Close Vocs Code and tools using this checkout. Waiting up to 2 minutes. PIDs:', owners.join(', '));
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
    // No record means backup never reached this item, or it was already restored.
    const absent = existsSync(saved + '.absent');
    if (!absent && !existsSync(saved)) continue;
    if (existsSync(item)) await move(item, backup + '/failed/' + item);
    if (!absent) await move(saved, item);
    else rmSync(saved + '.absent');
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
  await run('git', ['pull', '--ff-only']);
  await waitForExit();
  mkdirSync(backup);
  try {
    mkdirSync(backup + '/relay/public', { recursive: true });
    for (const item of outputs) {
      const saved = backup + '/' + item;
      if (existsSync(item)) await move(item, saved);
      else writeFileSync(saved + '.absent', '');
    }
    await run(process.execPath, [npm, 'ci', '--include=dev']);
    if (!process.env.ELECTRON_EXEC_PATH) {
      await run(process.execPath, ['-e', "require('electron')"]);
    }
    await run(process.execPath, [npm, 'run', 'build']);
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

if (process.argv[2] === '--writer' && process.send) {
  process.exitCode = 1; // No dispatch if the updater exited before publishing the PID.
  process.once('message', ({ program, args }) => {
    const result = spawnSync(program, args, { stdio: 'inherit' });
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status ?? 1;
  });
} else try {
  if (process.platform === 'win32') lock.listen('\\\\.\\pipe\\vocs-update-' + key.toString('hex'));
  else lock.listen({ host: '127.0.0.1', port: 20000 + key.readUInt16LE() % 20000, exclusive: true });
  await once(lock, 'listening');
  try {
    claim();
    checkWriter();
    await update();
    // Preview would otherwise empty out/ and rebuild outside the transaction.
    await run(process.execPath, [npm, 'start', '--', '--skipBuild']);
  } finally {
    lock.close();
  }
} catch (error) {
  console.error('Update stopped:', error.code === 'EADDRINUSE'
    ? 'Another update or preview is active, or the checkout lock address is in use. Retry after it is released.' : error.message);
  process.exitCode = 1;
}
