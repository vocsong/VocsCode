import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { matchesBuilderLifecyclePath } from '../scripts/builder-lifecycle-scope.mjs';
import { windowsOfflineFiles } from '../scripts/test-platform-gates.mjs';

const root = path.resolve(import.meta.dirname, '..');
const cli = (args: string[], input = '') => spawnSync(process.execPath, ['scripts/builder-lifecycle-scope.mjs', ...args], {
  cwd: root, encoding: 'utf8', input
});

describe('Builder lifecycle scope', () => {
  it.each([
    ['src/main/skill-pack-bundle.ts', true],
    ['tests/playbook-builders.test.ts', true],
    ['tests/playbook-builders-cleanup.test.ts', true],
    ['tests/pi-builder-wake.test.ts', true],
    ['tests/playbook-builders-future.test.ts', true],
    ['tests/v-playbooks.test.ts', false],
    ['tests/process-snapshot.test.ts', false],
    ['tests/playbook-builders-helper.ts', false],
    ['tests/playbook-builders/nested.test.ts', false],
    ['resources/pi/builder-wake.ts', false],
    ['.github/workflows/ci.yml', false],
    ['scripts/builder-lifecycle-scope.mjs', false],
    ['tests/builder-lifecycle-scope.test.ts', false]
  ] as const)('matches %s: %s', (file, expected) => {
    expect(matchesBuilderLifecyclePath(file)).toBe(expected);
  });

  it.each([
    ['', 'false'],
    ['.github/workflows/ci.yml\0tests/ci-workflow.test.ts\0', 'false'],
    ['docs/a\ntests/pi-builder-wake.test.ts\0', 'false'],
    ['.github/workflows/ci.yml\0tests/pi-builder-wake.test.ts\0', 'true']
  ])('writes only the scope output for %j', (input, run) => {
    const result = cli([], input);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trimEnd()).toBe(`run=${run}`);
  });

  it('lists the Builder tests and the relevant Windows-gated suite, without unrelated Windows suites', () => {
    const result = cli(['--files']);
    expect(result.status, result.stderr).toBe(0);
    const files = result.stdout.trimEnd().split('\n');
    expect(files).toEqual(expect.arrayContaining([
      'tests/pi-builder-wake.test.ts', 'tests/playbook-builders-cleanup.test.ts', 'tests/playbook-builders.test.ts'
    ]));
    expect(new Set(files).size).toBe(files.length);
    expect(files.every(matchesBuilderLifecyclePath)).toBe(true);
    const windowsBuilders = windowsOfflineFiles(root).filter(matchesBuilderLifecyclePath);
    expect(windowsBuilders).toContain('tests/playbook-builders-cleanup.test.ts');
    expect(files).toEqual(expect.arrayContaining(windowsBuilders));
  });
});
