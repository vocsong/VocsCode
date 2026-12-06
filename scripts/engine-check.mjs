/**
 * Run the standalone Rust checks from the repository root:
 * node scripts/engine-check.mjs static|test|pi
 * static checks formatting and Clippy; test runs the locked workspace suite.
 * pi builds the Node worker and runs the opt-in CLI proof (set VOCS_CODE_PI_SDK_PACKAGE_DIR).
 */
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const commands = {
  static: [['fmt', '--all', '--check'], ['clippy', '--locked', '--all-targets', '--', '-D', 'warnings']],
  test: [['test', '--locked']],
  pi: [['test', '--locked', '-p', 'vocs-engine-cli', '--test', 'pi_offline', '--', '--ignored']],
};
const mode = process.argv[2];
if (process.argv.length !== 3 || !Object.hasOwn(commands, mode)) {
  console.error('Usage: node scripts/engine-check.mjs static|test|pi');
  process.exit(2);
}

const executable = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
const options = {
  cwd: fileURLToPath(new URL('../engine/', import.meta.url)),
  env: { ...process.env, RUSTFLAGS: '-D warnings' },
  stdio: 'inherit',
};
if (mode === 'pi') {
  const sdk = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
  if (!sdk?.trim()) {
    console.error('Set VOCS_CODE_PI_SDK_PACKAGE_DIR to the Pi SDK 1.8.0 package directory to run the offline Pi proof.');
    process.exit(2);
  }
  const root = fileURLToPath(new URL('../', import.meta.url));
  const build = spawnSync(process.execPath, ['scripts/build-engine-worker.mjs'], { cwd: root, stdio: 'inherit' });
  if (build.error || build.signal) {
    console.error(`Could not build the engine worker: ${build.error?.message ?? build.signal}`);
  }
  if (build.status !== 0) process.exit(build.status ?? 1);
  Object.assign(options.env, {
    VOCS_ENGINE_NODE: process.execPath,
    VOCS_ENGINE_WORKER: join(root, 'dist', 'engine-worker', 'worker.mjs'),
    VOCS_ENGINE_RESOURCES: join(root, 'resources'),
    VOCS_CODE_PI_SDK_PACKAGE_DIR: resolve(sdk),
  });
}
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
