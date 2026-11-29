/**
 * E2E suites launch the built out/ directory, not the sources. A run against a stale build passes or
 * fails on old code, so the guard refuses it: out/ must exist and be newer than every source file
 * under src/ and resources/ (tracked or new, as Git lists them; ignored files such as a staged
 * runtime do not count).
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/** The entry points electron-vite writes on every build. */
export const BUILD_OUTPUTS = ['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html'];
/** Suites that never launch out/: the web dashboard drives its own bundle in a bare Electron shell. */
const NO_DESKTOP_BUILD = new Set(['tests/e2e.web-dashboard.test.ts']);
export const ALLOW_STALE_ENV = 'VOCS_CODE_E2E_ALLOW_STALE_BUILD';

/** @param {string} root @returns {string[]} repo-relative source files */
function sourceFiles(root) {
  const git = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'src', 'resources'], { cwd: root, encoding: 'utf8' });
  if (!git.error && git.status === 0) return git.stdout.split('\0').filter(Boolean);
  // Outside a Git checkout, walk the trees.
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel); else out.push(rel);
    }
  };
  walk('src');
  walk('resources');
  return out;
}

/** @param {string} file */
function mtime(file) {
  try { return statSync(file).mtimeMs; } catch { return undefined; }
}

/**
 * Why the requested suites must not run against out/, or undefined when they may.
 * @param {{ root: string, files: string[], env?: Record<string, string | undefined> }} options
 */
export function staleBuildReason({ root, files, env = process.env }) {
  if (env[ALLOW_STALE_ENV] === '1' || env.HARNESS_E2E_EXE) return undefined;
  const desktop = files.some((file) => !NO_DESKTOP_BUILD.has(path.relative(root, path.resolve(root, file)).replace(/\\/g, '/')));
  if (!desktop) return undefined;
  const built = BUILD_OUTPUTS.map((file) => [file, mtime(path.join(root, file))]);
  const missing = built.find(([, time]) => time === undefined);
  if (missing) return `${missing[0]} is missing: run \`npm run build\` first, E2E launches the built out/ directory.`;
  const builtAt = Math.min(...built.map(([, time]) => time));
  let newest;
  for (const file of sourceFiles(root)) {
    const time = mtime(path.join(root, file));
    if (time !== undefined && time > builtAt && (!newest || time > newest.time)) newest = { file, time };
  }
  if (!newest) return undefined;
  return `out/ is older than ${newest.file}: run \`npm run build\` first, E2E launches the built out/ directory (set ${ALLOW_STALE_ENV}=1 to run against it anyway).`;
}
