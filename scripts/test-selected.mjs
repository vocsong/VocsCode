#!/usr/bin/env node
/** Internal runner for selections that require the exact CSS layer suite. The selection travels
 * over stdin, never as filename filters (substring matches limited by the process argv size). */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CSS_LAYER_SUITE } from './test-changed-scope.mjs';

/** @type {{ action: 'list' | 'run', base?: string, files?: string[], listFile?: string, report?: string, parallel?: boolean }} */
const { action, base, files, listFile, report, parallel } = JSON.parse(readFileSync(0, 'utf8'));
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
  root, run: true, watch: false, changed: base ?? false,
  ...(parallel ? { fileParallelism: true, maxWorkers: 2 } : {}),
  ...(report ? { reporters: ['default', 'json'], outputFile: report } : {}),
});
try {
  // Both lists respect the actual Vitest project, include and exclude config. Do not make a
  // synthetic spec from a path: a suite excluded by config must not turn into a green plan.
  // Passing `exclude` to createVitest replaces the config's exclusions rather than adding to them.
  const all = (await ctx.globTestSpecifications()).filter((spec) => relative(spec) !== LIVE);
  const css = all.filter((spec) => relative(spec) === CSS_LAYER_SUITE);
  if (!css.length) throw new Error(`Required suite ${CSS_LAYER_SUITE} is missing or excluded by Vitest`);
  const named = files && new Set(files);
  let selected = all;
  if (named) selected = all.filter((spec) => named.has(relative(spec)));
  else if (base) {
    const affected = await ctx.getRelevantTestSpecifications();
    selected = [...affected.filter((spec) => ![CSS_LAYER_SUITE, LIVE].includes(relative(spec))), ...css];
  }
  if (action === 'list') {
    if (listFile) writeFileSync(listFile, JSON.stringify(selected.map((spec) => ({ file: spec.moduleId }))));
    else for (const line of selected.map((spec) => `${spec.project.name ? `[${spec.project.name}] ` : ''}${relative(spec)}`).sort()) console.log(line);
  } else {
    await ctx.standalone(); // Initialize Vitest's reporters before running the exact specs.
    const { testModules } = await ctx.runTestSpecifications(selected, !files && !base);
    if (!testModules.some((module) => relative(module) === CSS_LAYER_SUITE)) {
      throw new Error(`Required suite ${CSS_LAYER_SUITE} was not collected by Vitest`);
    }
  }
} finally {
  await ctx.close();
}
