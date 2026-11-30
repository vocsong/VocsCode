$ErrorActionPreference = 'Stop'
Add-Type @'
using System.Runtime.InteropServices;
public static class ReplayConsole {
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(int pid);
  private delegate bool Handler(int code);
  private static readonly Handler Ignore = code => true;
  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetConsoleCtrlHandler(Handler handler, bool add);
  public static bool IgnoreHere() { return SetConsoleCtrlHandler(Ignore, true); }
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GenerateConsoleCtrlEvent(int code, int group);
}
'@
# Start-Process gives replay its own console. child.kill() would call TerminateProcess,
# not deliver SIGINT/SIGTERM on Windows. Ctrl-Break works even when the launching
# environment disables Ctrl-C, as in some non-interactive test runners.
$stdout = "$($env:REPLAY_MARKER).stdout"
$stderr = "$($env:REPLAY_MARKER).stderr"
$replay = Start-Process -FilePath $env:REPLAY_NODE -ArgumentList $env:REPLAY_COMMAND -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
try {
  # Keep the process handle open so .NET can read ExitCode after the process is gone.
  [void]$replay.Handle
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while (-not (Test-Path -LiteralPath $env:REPLAY_MARKER)) {
    if ($replay.HasExited -or [DateTime]::UtcNow -ge $deadline) { throw 'Vitest never wrote the marker' }
    Start-Sleep -Milliseconds 50
  }
  [void][ReplayConsole]::FreeConsole()
  if (-not [ReplayConsole]::AttachConsole($replay.Id)) { throw 'Could not attach to the replay console' }
  if (-not [ReplayConsole]::IgnoreHere()) { throw 'Could not ignore the local console event' }
  if (-not [ReplayConsole]::GenerateConsoleCtrlEvent(1, 0)) { throw 'Could not send Ctrl-Break' }
  if (-not $replay.WaitForExit(20000)) { throw 'Replay did not exit after Ctrl-Break' }
  exit $replay.ExitCode
} finally {
  if (-not $replay.HasExited) { $replay.Kill(); $replay.WaitForExit() }
  Get-Content -LiteralPath $stdout, $stderr | ForEach-Object { [Console]::Error.WriteLine($_) }
}
