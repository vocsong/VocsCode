#!/usr/bin/env node
/**
 * node scripts/builder-lifecycle-scope.mjs < changed-paths
 * Read NUL-delimited repo-relative paths (git diff --name-only -z); print run=true|false for
 * $GITHUB_OUTPUT. With --files, instead print one repo-relative Builder test path per line.
 * Exit 0 on a decision or list, 1 on I/O error, 2 on invalid arguments.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// These suites invoke builders.mjs. Keep them in the selection even if a file disappears,
// so Vitest and the report check cannot silently accept a partial run.
const requiredSuites = [
  'tests/pi-builder-wake.test.ts',
  'tests/playbook-acceptance.test.ts',
  'tests/playbook-builders-cleanup.test.ts',
  'tests/playbook-builders.test.ts'
];
export const builderLifecyclePatterns = Object.freeze([
  /^resources\/skills\/vcore\/scripts\//,
  /^resources\/skills\/vfeature\/pi\//,
  /^tests\/playbook-acceptance\.test\.ts$/,
  /^tests\/playbook-builders[^/]*\.test\.ts$/,
  /^tests\/pi-builder-wake\.test\.ts$/
]);

/** @param {string} file Repo-relative Git path (forward slashes). */
export function matchesBuilderLifecyclePath(file) {
  return builderLifecyclePatterns.some((pattern) => pattern.test(file));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  try {
    if (args.length === 0) {
      const files = readFileSync(0, 'utf8').split('\0');
      console.log(`run=${files.some(matchesBuilderLifecyclePath)}`);
    } else if (args.length === 1 && args[0] === '--files') {
      // Run every Builder suite, including those in the Windows-only selection.
      const discovered = readdirSync(path.resolve(import.meta.dirname, '../tests'))
        .map((name) => `tests/${name}`).filter(matchesBuilderLifecyclePath);
      const suites = new Set([...requiredSuites, ...discovered]);
      console.log([...suites].sort((a, b) => a < b ? -1 : a > b ? 1 : 0).join('\n'));
    } else {
      console.error('usage: node scripts/builder-lifecycle-scope.mjs [--files]');
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
