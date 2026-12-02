import { spawnSync } from 'node:child_process';

/**
 * Which offline tests a develop PR runs, locally (test:changed) and in the hosted gate (test:pr). `vitest --changed` follows the import graph, which
 * cannot see a dependency bump or a build/test config edit, so those escalate to the full suite.
 */

/** Files whose change can break any test without any test importing them. */
const FULL_RUN = [
  /^package\.json$/,
  /^package-lock\.json$/,
  /^npm-shrinkwrap\.json$/,
  /^tsconfig[^/]*\.json$/,
  /^relay\/tsconfig[^/]*\.json$/,
  // vitest.config.ts, vitest.relay.config.ts, vite.config.web.ts, electron.vite.config.ts
  /^(?:electron\.)?vite(?:st)?(?:\.[\w-]+)*\.config(?:\.[\w-]+)*\.[cm]?[jt]s$/
];

/** @param {string[]} files repo-relative, forward-slash paths changed since the base */
export function fullRunReason(files) {
  return files.map((file) => file.replace(/\\/g, '/')).find((file) => FULL_RUN.some((pattern) => pattern.test(file)));
}

/**
 * Suites that check source files by reading them from disk. `vitest --changed` follows imports
 * only, so it never selects these when only the scanned files change.
 */
const SCANNED = [
  { files: /^src\/renderer\/.*\.css$/, suite: 'tests/store-reset-and-layers.test.ts' },
];

/** @param {string[]} files repo-relative paths changed since the base */
export function scannedSuites(files) {
  const normalized = files.map((file) => file.replace(/\\/g, '/'));
  return [...new Set(SCANNED.filter(({ files: pattern }) => normalized.some((file) => pattern.test(file))).map(({ suite }) => suite))].sort();
}

/** Suites that need Electron, a provider, an installed runtime or a deployment; never in an offline gate. */
const OPT_IN = /^tests\/(?:e2e\.|smoke\.)|\.integration\.test\.tsx?$/;

/**
 * The affected offline test files the reviewed allowlist does not already cover.
 * @param {string[]} affected repo-relative test files from `vitest list --changed`
 * @param {string[]} allowlist
 */
export function affectedExtras(affected, allowlist) {
  const listed = new Set(allowlist);
  return [...new Set(affected.map((file) => file.replace(/\\/g, '/')))]
    .filter((file) => !listed.has(file) && !OPT_IN.test(file))
    .sort();
}

/** @param {string} root @param {string[]} args */
function git(root, args) {
  const run = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(run.stderr.trim() || `git ${args.join(' ')} failed`);
  return run.stdout;
}

/** The commit a ref names, or undefined when it does not resolve (no fetch, no such branch). */
export function resolveBase(root, ref) {
  try {
    return git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Match Vitest's `--changed` view: the branch diff from the merge base, staged changes and working
 * tree edits. Comparing directly to the base tip would also count upstream-only changes. Both sides
 * of a rename are included so a moved toolchain file still triggers the full run.
 * @param {string} root @param {string} base a commit
 */
export function changedFiles(root, base) {
  return [...new Set([
    git(root, ['diff', '--no-renames', '--name-only', '-z', `${base}...HEAD`, '--']),
    git(root, ['diff', '--cached', '--no-renames', '--name-only', '-z', '--']),
    git(root, ['ls-files', '--others', '--modified', '--exclude-standard', '-z']),
  ].join('').split('\0').filter(Boolean))];
}
