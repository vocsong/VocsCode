/**
 * Run the standalone Rust checks from the repository root:
 * node scripts/engine-check.mjs static|test|pi|readiness [--package <dir>]
 * static checks formatting and Clippy; test runs the locked workspace suite.
 * pi and readiness build the Node worker for opt-in CLI proofs on Windows or Linux.
 * pi needs VOCS_CODE_PI_SDK_PACKAGE_DIR; readiness uses only local fake CLIs.
 * With --package (test, pi or readiness), the CLI suites run against a built engine package
 * (scripts/package-engine.mjs): its vocs-engine binary, worker bundle and resources.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const commands = {
  static: [['fmt', '--all', '--check'], ['clippy', '--locked', '--all-targets', '--', '-D', 'warnings']],
  test: [['test', '--locked']],
  pi: [['test', '--locked', '-p', 'vocs-engine-cli', '--test', 'pi_offline', '--', '--ignored']],
  readiness: [['test', '--locked', '-p', 'vocs-engine-cli', '--test', 'readiness_offline', '--', '--ignored', '--nocapture']],
};
const [mode, flag, packageArg, ...extra] = process.argv.slice(2);
const packaged = flag === '--package';
if (
  !Object.hasOwn(commands, mode) ||
  extra.length !== 0 ||
  (flag !== undefined && (!packaged || !packageArg || mode === 'static'))
) {
  console.error('Usage: node scripts/engine-check.mjs static|test|pi|readiness [--package <dir>]');
  process.exit(2);
}

const executable = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
const options = {
  cwd: fileURLToPath(new URL('../engine/', import.meta.url)),
  env: { ...process.env, RUSTFLAGS: '-D warnings' },
  stdio: 'inherit',
};
const optIn = mode === 'pi' || mode === 'readiness';
let pkg;
if (packaged) {
  const dir = resolve(packageArg);
  pkg = {
    bin: join(dir, 'bin', process.platform === 'win32' ? 'vocs-engine.exe' : 'vocs-engine'),
    worker: join(dir, 'worker', 'worker.mjs'),
    resources: join(dir, 'resources'),
  };
  const missing = Object.values(pkg).filter((path) => !existsSync(path));
  if (missing.length) {
    console.error(`Not an engine package (missing ${missing.join(', ')}); build one with scripts/package-engine.mjs.`);
    process.exit(2);
  }
  // Only the CLI suites start vocs-engine; the other crates' tests are unaffected.
  options.env.VOCS_ENGINE_BIN = pkg.bin;
}
if (optIn) {
  if (process.platform !== 'win32' && process.platform !== 'linux') {
    console.error('The offline CLI proofs are supported only on Windows and Linux.');
    process.exit(2);
  }
  const sdk = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
  if (mode === 'pi' && !sdk?.trim()) {
    console.error('Set VOCS_CODE_PI_SDK_PACKAGE_DIR to the Pi SDK 1.8.0 package directory to run the offline Pi proof.');
    process.exit(2);
  }
  const root = fileURLToPath(new URL('../', import.meta.url));
  if (!pkg) {
    const build = spawnSync(process.execPath, ['scripts/build-engine-worker.mjs'], { cwd: root, stdio: 'inherit' });
    if (build.error || build.signal) {
      console.error(`Could not build the engine worker: ${build.error?.message ?? build.signal}`);
    }
    if (build.status !== 0) process.exit(build.status ?? 1);
  }
  Object.assign(options.env, {
    VOCS_ENGINE_NODE: process.execPath,
    VOCS_ENGINE_WORKER: pkg?.worker ?? join(root, 'dist', 'engine-worker', 'worker.mjs'),
    VOCS_ENGINE_RESOURCES: pkg?.resources ?? join(root, 'resources'),
  });
  if (mode === 'pi') options.env.VOCS_CODE_PI_SDK_PACKAGE_DIR = resolve(sdk);
}
// The pinned verifier passes USERPROFILE but not LOCALAPPDATA. Windows fixture
// directories need a private, local parent. Never substitute a shared temp root.
if (process.platform === 'win32' && mode === 'test' && !options.env.LOCALAPPDATA && options.env.USERPROFILE) {
  const local = join(options.env.USERPROFILE, 'AppData', 'Local');
  if (existsSync(local)) options.env.LOCALAPPDATA = local;
}
const cargoOptions = optIn
  ? { ...options, stdio: ['inherit', 'pipe', 'inherit'], encoding: 'utf8' }
  : options;
let cargo = executable;
for (const args of commands[mode]) {
  let result = spawnSync(cargo, args, cargoOptions);
  if (result.error?.code === 'ENOENT' && cargo === executable) {
    cargo = join(homedir(), '.cargo', 'bin', executable);
    result = spawnSync(cargo, args, cargoOptions);
  }
  if (optIn && result.stdout) process.stdout.write(result.stdout);
  if (result.error?.code === 'ENOENT') {
    console.error('Rust is missing: install rustup and make cargo available on PATH or in ~/.cargo/bin.');
  } else if (result.error || result.signal) {
    console.error(`Could not run cargo ${args[0]}: ${result.error?.message ?? result.signal}`);
  }
  if (result.status !== 0 || result.error || result.signal) {
    process.exitCode = result.status || 1;
    break;
  }
  if (optIn) {
    // Each mode runs only its named suite. Reject an empty (or unexpected) green run.
    const summaries = result.stdout?.toString().match(/^test result: .+$/gm);
    const count = mode === 'pi' ? 3 : 1;
    const expected = `test result: ok. ${count} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in `;
    if (summaries?.length !== 1 || !summaries[0].startsWith(expected)) {
      console.error(`${mode}: expected exactly ${count} passed, 0 failed, and 0 ignored.`);
      process.exitCode = 1;
    }
  }
}
