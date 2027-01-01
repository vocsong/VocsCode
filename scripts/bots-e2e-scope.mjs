#!/usr/bin/env node
/**
 * node scripts/bots-e2e-scope.mjs <base-ref> <head-ref>
 * Decide whether a develop PR needs the Windows bots E2E test (tests/e2e.bots.test.ts), from its diff
 * against the merge base; print run=true|false for $GITHUB_OUTPUT. An empty or unreadable diff, or
 * imports that cannot be read, print true. Exit 0 on a decision, 2 on invalid arguments.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SUITE = 'tests/e2e.bots.test.ts';
const GUARD = 'scripts/e2e-guard.mjs';
const BOT_FILES = [
  /^src\/main\/(?:bots|review)\//,
  /^src\/renderer\/src\/components\/bots\//,
  /^src\/shared\/(?:ipc\/)?bot[^/]*\.ts$/,
  /^tests\/(?:e2e\.)?bots?[-.][^/]*\.tsx?$/,
  /^tests\/support\/bot[^/]*$/
];
// What the suite needs but no import shows: files it starts by path, and what builds and runs it.
const BY_PATH = [
  'resources/mcp/vocs-bots.mjs', 'tests/fixtures/gh-bare-remote.cjs',
  'package.json', 'package-lock.json', 'electron.vite.config.ts', 'vitest.config.ts',
  '.github/workflows/ci.yml', 'scripts/bots-e2e-scope.mjs', 'scripts/e2e-guard-times.json'
];

// Builds, starts and stops the bots with everything else, partly through what other phases hand over.
const STARTS_THE_APP = /^src\/main\/(?:index\.ts$|boot\/)/;

const TYPE_IMPORTS = /^(?:import|export) type\b[^'"]*['"][^'"]+['"]/gm;

/** @param {string} file Repo-relative Git path (forward slashes). */
export function isBotFile(file) {
  return BOT_FILES.some((pattern) => pattern.test(file));
}

/**
 * Every tracked file the suite depends on: the bot files, source one import away from bot source in
 * either direction, and all the test and script files the suite and its guard import. Read from the
 * imports, so there is no hand-kept list to go stale.
 * @param {string} root
 */
export function botsE2eFiles(root) {
  const tracked = new Set(execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 }).split('\0').filter(Boolean));
  const importsOf = (/** @type {string} */ file, /** @type {RegExp | string} */ ignore = '') => {
    const text = readFileSync(path.join(root, file), 'utf8').replace(ignore, '');
    return [...text.matchAll(/(?:\bfrom|\bimport|\bimport\(|\brequire\()\s*['"]((?:\.|@shared\/)[^'"]+)['"]/g)].flatMap(([, specifier]) => {
      const target = specifier.startsWith('.') ? path.posix.join(path.posix.dirname(file), specifier) : specifier.replace('@shared/', 'src/shared/');
      return [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`, `${target}/index.tsx`].find((name) => tracked.has(name)) ?? [];
    });
  };
  for (const file of [SUITE, GUARD]) if (!tracked.has(file)) throw new Error(`${file} is missing`);

  const files = new Set([...BY_PATH, ...[...tracked].filter((file) => isBotFile(file) || STARTS_THE_APP.test(file))]);
  const botSource = (/** @type {string} */ file) => file.startsWith('src/') && isBotFile(file);
  for (const file of tracked) {
    if (!/^src\/.*\.tsx?$/.test(file)) continue;
    // Bot code names by type what it is handed at run time (the session manager, GitHub), so its type
    // imports count. A file that takes only a type from bot code runs none of it; typecheck covers that.
    if (botSource(file)) for (const used of importsOf(file)) files.add(used);
    else if (importsOf(file, TYPE_IMPORTS).some(botSource)) files.add(file);
  }
  const queue = [SUITE, GUARD];
  for (const file of queue) {
    files.add(file);
    // Source the test names directly counts; what that source imports does not.
    if (!file.startsWith('src/')) for (const used of importsOf(file)) if (!queue.includes(used)) queue.push(used);
  }
  return files;
}

/** @param {string[]} files Every changed path, both sides of a rename included. @param {string} root */
export function needsBotsE2e(files, root) {
  if (files.length === 0 || files.some(isBotFile)) return true;
  const needed = botsE2eFiles(root);
  return files.some((file) => needed.has(file));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head, ...rest] = process.argv.slice(2);
  if (!base || !head || rest.length) {
    console.error('usage: node scripts/bots-e2e-scope.mjs <base-ref> <head-ref>');
    process.exitCode = 2;
  } else {
    let run = true;
    try {
      // Three dots diff from the merge base; --no-renames lists a rename's old path too.
      const files = execFileSync('git', ['diff', '--name-only', '-z', '--no-renames', '--end-of-options', `${base}...${head}`, '--'], { encoding: 'utf8' })
        .split('\0').filter(Boolean);
      run = needsBotsE2e(files, process.cwd());
    } catch (error) {
      console.error('bots-e2e-scope: cannot tell the scope; running the test.', error);
    }
    console.log(`run=${run}`);
  }
}
