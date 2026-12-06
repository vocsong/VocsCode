/**
 * Run the standalone Rust checks from the repository root:
 * node scripts/engine-check.mjs static|test
 * static checks formatting and Clippy; test runs the locked workspace suite.
 */
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const commands = {
  static: [['fmt', '--all', '--check'], ['clippy', '--locked', '--all-targets', '--', '-D', 'warnings']],
  test: [['test', '--locked']],
};
const mode = process.argv[2];
if (process.argv.length !== 3 || (mode !== 'static' && mode !== 'test')) {
  console.error('Usage: node scripts/engine-check.mjs static|test');
  process.exit(2);
}

const executable = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
const options = {
  cwd: fileURLToPath(new URL('../engine/', import.meta.url)),
  env: { ...process.env, RUSTFLAGS: '-D warnings' },
  stdio: 'inherit',
};
let cargo = executable;
for (const args of commands[mode]) {
  let result = spawnSync(cargo, args, options);
  if (result.error?.code === 'ENOENT' && cargo === executable) {
    cargo = join(homedir(), '.cargo', 'bin', executable);
    result = spawnSync(cargo, args, options);
  }
  if (result.error?.code === 'ENOENT') {
    console.error('Rust is missing: install rustup and make cargo available on PATH or in ~/.cargo/bin.');
  } else if (result.error || result.signal) {
    console.error(`Could not run cargo ${args[0]}: ${result.error?.message ?? result.signal}`);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}
