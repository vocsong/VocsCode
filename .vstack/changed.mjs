// Policy entry only: package.json independently requires offline.full. Never narrow test:changed or CI.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { changedFiles, fullRunReason, resolveBase } from '../scripts/test-changed-scope.mjs';

export function inventoryTargets(before, after, changed) {
  if (!changed.includes('package.json') || fullRunReason(changed.filter(file => file !== 'package.json'))) return [];
  const script = JSON.parse(before).scripts?.['test:e2e:ci'];
  if (!script?.startsWith('node scripts/e2e-guard.mjs ')) return [];
  const key = `"test:e2e:ci": ${JSON.stringify(script)}`;
  // Require a single literal suite insertion: even unrelated whitespace edits fall back.
  const added = changed.filter(file => /^tests\/e2e\.[\w-]+\.test\.ts$/.test(file) && !script.split(' ').includes(file));
  const next = JSON.parse(after).scripts?.['test:e2e:ci'];
  if (typeof next !== 'string' || next === script || !added.some(file => next.replace(` ${file}`, '') === script)) return [];
  if (!before.includes(key) || before.replace(key, `"test:e2e:ci": ${JSON.stringify(next)}`) !== after) return [];
  return changed.filter(file => /^tests\/(?!e2e\.|smoke\.)[\w-]+\.test\.tsx?$/.test(file));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.cwd();
  const base = resolveBase(root, process.env.VOCS_CODE_TEST_BASE || 'origin/develop');
  const changed = base ? changedFiles(root, base) : [];
  const files = changed.includes('package.json') ? inventoryTargets(
    execFileSync('git', ['show', `${base}:package.json`], { encoding: 'utf8' }),
    readFileSync('package.json', 'utf8').replaceAll('\r\n', '\n'), changed,
  ).filter(file => existsSync(file)) : [];
  // Vitest applies --shard after graph selection. A singleton cannot produce two
  // nonempty reports, so run it in both checks. Discovery alone never earns credit.
  const count = files.length || JSON.parse(execFileSync(process.execPath,
    ['scripts/test-changed.mjs', '--plan'], { encoding: 'utf8' })).suites.length;
  if (!/^--shard=[12]\/2$/.test(process.argv[2])) throw new Error('Expected affected shard 1/2 or 2/2');
  // The planner can add one CSS suite outside the CLI graph.
  if (count <= 2) process.argv.splice(2, 1);
  if (!files.length) await import('../scripts/test-changed.mjs');
  else {
    console.log('E2E inventory addition; offline.full separately required. Changed tests:', files);
    const run = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...files, ...process.argv.slice(2)], { stdio: 'inherit' });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  }
}
