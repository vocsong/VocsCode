/**
 * Build the standalone Vocs Engine package for this platform:
 * node scripts/package-engine.mjs [--out <dir>]
 * Writes <out>/vocs-engine-<version>-<os>-<arch>/ with the release `vocs-engine` binary, the
 * self-contained Node worker bundle, the Pi resources the worker loads, a manifest and SHA256SUMS.
 * <out> defaults to dist/engine-package. Needs Rust (cargo on PATH or in ~/.cargo/bin) and the
 * repository's dev dependencies (for the worker bundle). Honours CARGO_TARGET_DIR.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const outFlag = args.indexOf('--out');
if (args.length !== 0 && !(args.length === 2 && outFlag === 0)) {
  console.error('Usage: node scripts/package-engine.mjs [--out <dir>]');
  process.exit(2);
}
const out = resolve(outFlag === 0 ? args[1] : join(root, 'dist', 'engine-package'));

const platforms = { win32: 'windows', linux: 'linux' };
const os = platforms[process.platform];
if (!os) {
  console.error('The engine package is supported only on Windows and Linux.');
  process.exit(2);
}
const arch = process.arch;

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { stdio: 'inherit', ...options });
  if (result.error?.code === 'ENOENT') return result;
  if (result.error || result.signal || result.status !== 0) {
    console.error(`${command} ${commandArgs.join(' ')} failed: ${result.error?.message ?? result.signal ?? `exit ${result.status}`}`);
    process.exit(result.status || 1);
  }
  return result;
}

function cargo(commandArgs) {
  const name = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
  const options = { cwd: join(root, 'engine'), env: { ...process.env, RUSTFLAGS: '-D warnings' } };
  if (run(name, commandArgs, options).error?.code !== 'ENOENT') return;
  if (run(join(homedir(), '.cargo', 'bin', name), commandArgs, options).error?.code === 'ENOENT') {
    console.error('Rust is missing: install rustup and make cargo available on PATH or in ~/.cargo/bin.');
    process.exit(2);
  }
}

function workspaceVersion() {
  const manifest = readFileSync(join(root, 'engine', 'Cargo.toml'), 'utf8');
  const section = manifest.slice(manifest.indexOf('[workspace.package]'));
  const version = /^version\s*=\s*"([^"]+)"/m.exec(section)?.[1];
  if (!version) throw new Error('engine/Cargo.toml has no workspace version');
  return version;
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

// The commit the package was built from, and whether tracked files had uncommitted changes.
function gitSource() {
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  const status = spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8' });
  return {
    commit: head.status === 0 ? head.stdout.trim() : null,
    dirty: status.status === 0 ? status.stdout.trim() !== '' : null,
  };
}

cargo(['build', '--locked', '--release', '-p', 'vocs-engine-cli', '--bin', 'vocs-engine']);
run(process.execPath, [join(root, 'scripts', 'build-engine-worker.mjs')], { cwd: root });

const version = workspaceVersion();
const name = `vocs-engine-${version}-${os}-${arch}`;
const dest = join(out, name);
rmSync(dest, { recursive: true, force: true });
mkdirSync(join(dest, 'bin'), { recursive: true });

const exe = process.platform === 'win32' ? 'vocs-engine.exe' : 'vocs-engine';
const targetDir = process.env.CARGO_TARGET_DIR ? resolve(process.env.CARGO_TARGET_DIR) : join(root, 'engine', 'target');
cpSync(join(targetDir, 'release', exe), join(dest, 'bin', exe));
mkdirSync(join(dest, 'worker'));
cpSync(join(root, 'dist', 'engine-worker', 'worker.mjs'), join(dest, 'worker', 'worker.mjs'));
// The worker resolves Pi extensions from <resources>/pi, and the builder-wake extension from the
// bundled skills, falling back to node_modules/vstack in a checkout.
cpSync(join(root, 'resources', 'pi'), join(dest, 'resources', 'pi'), { recursive: true });
const wake = ['resources/skills/vfeature/pi/builder-wake.ts', 'node_modules/vstack/skills/vfeature/pi/builder-wake.ts']
  .map((path) => join(root, path))
  .find((path) => existsSync(path));
if (!wake) throw new Error('builder-wake.ts not found in resources/skills or node_modules/vstack');
mkdirSync(join(dest, 'resources', 'skills', 'vfeature', 'pi'), { recursive: true });
cpSync(wake, join(dest, 'resources', 'skills', 'vfeature', 'pi', 'builder-wake.ts'));
cpSync(join(root, 'LICENSE'), join(dest, 'LICENSE'));
cpSync(join(root, 'docs', 'ENGINE.md'), join(dest, 'ENGINE.md'));

const workerSource = readFileSync(join(root, 'src', 'engine-worker', 'host.ts'), 'utf8');
const workerVersion = /worker:\s*'([^']+)'/.exec(workerSource)?.[1] ?? null;
const sdkVersion = /PI_SDK_COMPATIBLE_VERSION\s*=\s*'([^']+)'/.exec(readFileSync(join(root, 'resources', 'pi', 'sdk-version.mjs'), 'utf8'))?.[1] ?? null;
if (!workerVersion || !sdkVersion) throw new Error('could not read the worker or Pi SDK version for the manifest');

const listed = files(dest).sort().map((file) => ({
  path: relative(dest, file).split(sep).join('/'),
  bytes: statSync(file).size,
  sha256: sha256(file),
}));
const manifest = {
  name: 'vocs-engine',
  version,
  target: { os, arch },
  ...gitSource(),
  protocol: { client: 1, worker: 1, worker_revision: 4 },
  worker: { version: workerVersion, runtime: 'node', entry: 'worker/worker.mjs' },
  adapters: { pi: { runtime: 'sdk', sdk_version: sdkVersion } },
  external_dependencies: [
    { name: 'node', version: '>=22.19', required: true, why: 'runs worker/worker.mjs' },
    { name: '@earendil-works/pi-coding-agent', version: sdkVersion, required: true, why: 'the Pi SDK the worker drives; installed separately, path given in the serve config' },
    { name: 'claude', version: null, required: false, why: 'official Claude Code CLI, only for the readiness probe' },
    { name: 'agy', version: null, required: false, why: 'official Antigravity CLI, only for the readiness probe' },
  ],
  files: listed,
};
writeFileSync(join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
const sums = files(dest).sort()
  .map((file) => `${sha256(file)}  ${relative(dest, file).split(sep).join('/')}`)
  .join('\n') + '\n';
writeFileSync(join(dest, 'SHA256SUMS'), sums);
console.log(JSON.stringify({ outcome: 'packaged', path: dest, version, target: manifest.target, files: listed.length }));
