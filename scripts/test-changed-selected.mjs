#!/usr/bin/env node
/** Exact offline selections for test:changed and test:pr. Keep this under test-changed*.mjs so
 * the trusted planner detects changes to its discovery inputs. File lists travel over stdin;
 * --css-layers independently runs just the CSS layer suite for check policy. */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CSS_LAYER_SUITE } from './test-changed-scope.mjs';

const cssOnly = process.argv.length === 3 && process.argv[2] === '--css-layers';
if (!cssOnly && process.argv.length > 2) throw new Error('Expected --css-layers or an exact selection on stdin');
/** @type {{ action: 'list' | 'run', base?: string, files?: string[], listFile?: string, report?: string, parallel?: boolean }} */
const { action, base, files, listFile, report, parallel } = cssOnly
  ? { action: 'run', files: [CSS_LAYER_SUITE] }
  : JSON.parse(readFileSync(0, 'utf8'));
const requiresCss = !files || files.includes(CSS_LAYER_SUITE);
const root = process.cwd();
/** @param {{ moduleId: string }} spec */
const relative = (spec) => path.relative(root, spec.moduleId).split(path.sep).join('/');
const LIVE = 'tests/smoke.remote-live.test.ts';

// Match Vitest's CLI environment; the programmatic API itself does not set it.
process.env.TEST = 'true';
process.env.VITEST = 'true';
process.env.NODE_ENV ??= 'test';
// Resolve the installed entry point like the CLI bootstrap, without loading Vitest's optional
// ambient types into unrelated JavaScript scripts during type-aware lint.
const { createVitest } = await import(import.meta.resolve('vitest/node'));
const ctx = await createVitest('test', {
  root, run: true, watch: false, changed: base ?? false, passWithNoTests: false,
  cliExclude: [LIVE],
  ...(parallel ? { fileParallelism: true, maxWorkers: 2 } : {}),
  ...(report ? { reporters: ['default', 'json'], outputFile: report } : {}),
});
try {
  // Use discovered specs, not synthetic paths that could bypass project includes or exclusions.
  const all = (await ctx.globTestSpecifications()).filter((spec) => relative(spec) !== LIVE);
  const css = all.filter((spec) => relative(spec) === CSS_LAYER_SUITE);
  if (requiresCss && !css.length) throw new Error(`Required suite ${CSS_LAYER_SUITE} is missing or excluded by Vitest`);
  const named = files && new Set(files);
  let selected = all;
  if (named) selected = all.filter((spec) => named.has(relative(spec)));
  else if (base) {
    // Vitest 4.1's getRelevantTestSpecifications re-globs, and named projects need not inherit
    // cliExclude. Give the same graph filter the exact, already-filtered offline specs instead.
    const affected = await ctx.specifications.filterTestsBySource(all);
    selected = [...affected.filter((spec) => relative(spec) !== CSS_LAYER_SUITE), ...css];
  }
  if (action === 'list') {
    if (listFile) writeFileSync(listFile, JSON.stringify(selected.map((spec) => ({ file: spec.moduleId }))));
    else for (const line of selected.map((spec) => `${spec.project.name ? `[${spec.project.name}] ` : ''}${relative(spec)}`).sort()) console.log(line);
  } else {
    if (cssOnly) {
      // Workers serialize their own project's expect options, not the root CLI override.
      for (const project of new Set(css.map((spec) => spec.project))) {
        project.config.expect = { ...project.config.expect, requireAssertions: true };
      }
    }
    await ctx.standalone(); // Initialize Vitest's reporters before running the exact specs.
    const { testModules } = await ctx.runTestSpecifications(selected, !files && !base);
    if (requiresCss) {
      const collected = testModules.filter((module) => relative(module) === CSS_LAYER_SUITE);
      if (!collected.length) throw new Error(`Required suite ${CSS_LAYER_SUITE} was not collected by Vitest`);
      let passed = false;
      for (const module of collected) {
        for (const test of module.children.allTests('passed')) {
          // Vitest flips it.fails to passed even when the failure was the no-assertion error.
          if (!test.options.fails) passed = true;
          else if (cssOnly) throw new Error(`Required suite ${CSS_LAYER_SUITE} ran an expected-failure test: ${test.fullName}`);
        }
      }
      if (!passed) throw new Error(`Required suite ${CSS_LAYER_SUITE} ran no passing tests`);
    }
  }
} finally {
  await ctx.close();
}
