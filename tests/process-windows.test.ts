/**
 * What Stop does to programs with a window, on the system the tests run on (spec 2026-12-26, B-52). A job can open the
 * user's browser or editor, and then nothing but a look at the program tells it from a server. The test compiles and
 * starts its own programs, off the screen, and ends only those.
 */
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WindowsProcessSource } from '../src/main/process-snapshot';
import { ProcessTracker } from '../src/main/process-tracker';

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const step of cleanup.splice(0).reverse()) await step(); });
/** Never 0, which would be this process. */
const alive = (pid: number): boolean => { if (!(pid > 0)) return false; try { process.kill(pid, 0); return true; } catch { return false; } };

/** Writes its PID to the first argument. `window`: shows one, off the screen. `parent`: also starts the program after it, with two arguments. Otherwise it only waits, like something in the tray. */
const PROGRAM = `using System; using System.Diagnostics; using System.Drawing; using System.IO; using System.Threading; using System.Windows.Forms;
class Quiet : Form { protected override bool ShowWithoutActivation { get { return true; } } }
static class Program { [STAThread] static void Main(string[] args) {
  if (args[1] == "parent") Process.Start(new ProcessStartInfo(args[2], "\\"" + args[3] + "\\" \\"" + args[4] + "\\"") { UseShellExecute = false, CreateNoWindow = true });
  if (args[1] == "tray") { File.WriteAllText(args[0], Process.GetCurrentProcess().Id.ToString()); Thread.Sleep(120000); return; }
  var form = new Quiet { ShowInTaskbar = false, StartPosition = FormStartPosition.Manual, Location = new Point(-30000, -30000), Size = new Size(200, 100), Text = "Vocs Code test" };
  form.Shown += (s, e) => File.WriteAllText(args[0], Process.GetCurrentProcess().Id.ToString());
  var timer = new System.Windows.Forms.Timer { Interval = 120000 }; timer.Tick += (s, e) => form.Close(); timer.Start();
  Application.Run(form);
} }`;

describe.runIf(process.platform === 'win32')('Stop and programs with a window, on Windows', () => {
  it('leaves what may hold something of the user, and names it, but ends a server', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-windows-')));
    cleanup.push(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
    await fs.writeFile(path.join(dir, 'program.cs'), PROGRAM);
    const compile = (name: string, type: string) => `Add-Type -TypeDefinition (Get-Content -Raw '${path.join(dir, 'program.cs')}') -ReferencedAssemblies System.Windows.Forms,System.Drawing -OutputAssembly '${path.join(dir, name)}' -OutputType ${type}`;
    // Windows knows two kinds of programs; both can show a window.
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `${compile('gui.exe', 'WindowsApplication')}; ${compile('console.exe', 'ConsoleApplication')}`], { windowsHide: true });
    const file = (name: string) => path.join(dir, `${name}.pid`);
    const server = path.join(dir, 'server.js');
    await fs.writeFile(server, "require('fs').writeFileSync(process.argv[2], String(process.pid)); setTimeout(() => {}, 120000);");
    // The way an agent's shell opens a page or an editor: `start`, whose shell is gone at once.
    const opens = (exe: string, name: string, ...args: string[]) => `spawn('cmd.exe', ['/d', '/s', '/c', ${JSON.stringify(`"start "" /b "${path.join(dir, exe)}" "${file(name)}" ${args.join(' ')}"`)}], { stdio: 'ignore', windowsVerbatimArguments: true, windowsHide: true });`;
    const harness: ChildProcess = spawn(process.execPath, ['-e', `const { spawn } = require('child_process'); process.stdin.once('data', () => {
      ${opens('gui.exe', 'window', 'window')} ${opens('gui.exe', 'tray', 'tray')} ${opens('console.exe', 'console', 'window')}
      ${opens('gui.exe', 'editor', 'parent', `"${process.execPath}"`, `"${server}"`, `"${file('inEditor')}"`)}
      spawn(process.execPath, [${JSON.stringify(server)}, ${JSON.stringify(file('server'))}], { stdio: 'ignore', detached: true, windowsHide: true });
    }); setTimeout(() => {}, 120000);`], { stdio: ['pipe', 'ignore', 'ignore'] });
    const names = ['window', 'tray', 'console', 'editor', 'inEditor', 'server'] as const;
    const pids: Record<string, number> = {};
    const tracker = new ProcessTracker({ source: new WindowsProcessSource(path.resolve(import.meta.dirname, '..', 'resources', 'processes', 'windows-process-snapshot.ps1')), rootPid: process.pid, internalPids: () => [process.pid], observeSpawns: false });
    cleanup.push(() => tracker.close(), () => { for (const pid of [harness.pid!, ...Object.values(pids)]) if (alive(pid)) process.kill(pid, 'SIGKILL'); });

    await tracker.refresh();
    tracker.claim(harness.pid!, { sessionId: 's_windows', harness: true });
    await tracker.refresh();
    harness.stdin!.write('go\n');
    await expect.poll(async () => {
      for (const name of names) pids[name] = Number(await fs.readFile(file(name), 'utf8').catch(() => '0'));
      return names.filter((name) => !pids[name] || !alive(pids[name]));
    }, { timeout: 30_000, interval: 100 }).toEqual([]);
    // As it was seen while its agent was at work.
    await tracker.refresh();
    const from = performance.now();
    let stoppedAfter = 0;
    expect(await tracker.endStarted(['s_windows'], async () => {
      stoppedAfter = performance.now() - from;
      const over = new Promise((resolve) => harness.once('exit', resolve));
      harness.kill();
      await over;
    })).toBe(true);
    console.log(`TIMING agent told to stop after ${stoppedAfter.toFixed(0)} ms, all over after ${(performance.now() - from).toFixed(0)} ms`);
    expect(Object.fromEntries(names.map((name) => [name, alive(pids[name]!)]))).toEqual({ window: true, tray: true, console: true, editor: true, inEditor: true, server: false });
    const left = tracker.leftRunning('s_windows', 0).join('\n');
    expect(left).toContain('gui');
    expect(left).toContain('console');
    expect(left).not.toMatch(/server\.js.*server\.pid/);
  }, 180_000);
});
