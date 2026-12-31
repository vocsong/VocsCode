/**
 * Programs that look to Windows like a browser, an editor or something in the tray. A test compiles and starts its
 * own, off the screen, so it never has to touch one of whoever works at this PC.
 */
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';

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

/** Never 0, which would be this process. */
export const alive = (pid: number): boolean => { if (!(pid > 0)) return false; try { process.kill(pid, 0); return true; } catch { return false; } };

/** Makes `gui.exe` and `console.exe` in `dir`. Windows knows these two kinds of programs; both can show a window. */
export async function compilePrograms(dir: string): Promise<void> {
  await fs.writeFile(path.join(dir, 'program.cs'), PROGRAM);
  const compile = (name: string, type: string) => `Add-Type -TypeDefinition (Get-Content -Raw '${path.join(dir, 'program.cs')}') -ReferencedAssemblies System.Windows.Forms,System.Drawing -OutputAssembly '${path.join(dir, name)}' -OutputType ${type}`;
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `${compile('gui.exe', 'WindowsApplication')}; ${compile('console.exe', 'ConsoleApplication')}`], { windowsHide: true });
}
