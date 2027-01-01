/**
 * Waits for the test process that started it to end, then ends the processes that carry its mark
 * (VOCS_TEST_RUN_MARK), and nothing else. Started by support/app-guard.mjs.
 */
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const mark = process.env.VOCS_TEST_RUN_MARK;
const windows = process.platform === 'win32';

/** Process id and command line of everything that runs. */
function processes() {
  if (!windows) {
    return execFileSync('ps', ['-ww', '-eo', 'pid=,args='], { encoding: 'utf8', maxBuffer: 1 << 26 }).split('\n')
      .map((line) => /^\s*(\d+)\s+(.*)$/.exec(line)).filter(Boolean).map(([, pid, command]) => ({ pid: Number(pid), command }));
  }
  const query = '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Where-Object CommandLine | ForEach-Object { "$($_.ProcessId) $($_.CommandLine -replace \'\\s+\', \' \')" }';
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { encoding: 'utf8', maxBuffer: 1 << 26, windowsHide: true }).split(/\r?\n/)
    .map((line) => /^(\d+) (.*)$/.exec(line)).filter(Boolean).map(([, pid, command]) => ({ pid: Number(pid), command }));
}

function end(pid) {
  try {
    if (windows) execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else {
      // Playwright makes each app the leader of its own group there.
      try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); }
    }
  } catch { /* It ended by itself, or with its parent. */ }
}

if (!mark) throw new Error('VOCS_TEST_RUN_MARK is not set');
if (process.argv[2] !== 'wait') {
  // Ending a process tree follows parents that still run, so the one that waits must not have one.
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'wait'], { detached: true, stdio: [3, 'ignore', 'ignore'], windowsHide: true }).unref();
} else {
  process.stdin.resume();
  await new Promise((resolve) => process.stdin.once('close', resolve).once('error', resolve));
  // A launch that was under way may show up a moment later, so it takes two empty looks to be done.
  for (let tries = 0, empty = 0; empty < 2 && tries < 20; tries++) {
    try {
      const left = processes().filter(({ pid, command }) => pid !== process.pid && command.includes(mark));
      for (const { pid } of left) end(pid);
      empty = left.length ? 0 : empty + 1;
    } catch { /* The list could not be read: look again. */ }
    await wait(1000);
  }
}
