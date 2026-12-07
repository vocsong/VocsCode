import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { WINDOWS_ALSO, scanTestSource, testFiles, windowsOfflineFiles } from '../scripts/test-platform-gates.mjs';

const root = path.resolve(import.meta.dirname, '..');

/** Deliberately opt-in E2E tiers. Every new e2e file needs either the no-key CI gate or a reason here. */
const excluded: Record<string, string> = {
  'e2e.approval.test.ts': 'live provider approval',
  'e2e.bots-scripted.test.ts': 'isolated test-only scripted Electron build',
  'e2e.electron.test.ts': 'live provider session',
  'e2e.packaged.test.ts': 'Windows unpacked app, dedicated release-tier CI job',
  'e2e.pi-tools.test.ts': 'installed Pi offline runtime',
  'e2e.pi-sdk.test.ts': 'installed Pi SDK with an offline provider',
  'e2e.update.test.ts': 'packaged app and staged update feed',
  'e2e.vesta.test.ts': 'installed Pi offline runtime',
};

describe('E2E suite inventory', () => {
  it('classifies every suite as no-key CI or an explicitly opt-in tier', () => {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const ci = [...pkg.scripts['test:e2e:ci'].matchAll(/tests\/(e2e\.[\w-]+\.test\.ts)\b/g)].map((match) => match[1]!);
    const files = readdirSync(path.join(root, 'tests')).filter((name) => /^e2e\.[\w-]+\.test\.ts$/.test(name));
    expect(new Set(ci).size, 'the CI command must not repeat a suite').toBe(ci.length);
    expect(ci.every((name) => !Object.hasOwn(excluded, name)), 'a no-key suite must not also be classified as opt-in').toBe(true);
    expect(Object.values(excluded).every(Boolean), 'opt-in suites need a reason').toBe(true);
    expect([...ci, ...Object.keys(excluded)].sort()).toEqual(files.sort());
  });
});

describe('test registration inventory', () => {
  const sources = testFiles(root).map((file) => ({ file, scan: scanTestSource(readFileSync(path.join(root, file), 'utf8'), file) }));

  it('finds the test files', () => {
    expect(sources.length).toBeGreaterThan(300);
  });

  it('registers no test inside an if, && or ?: at collection time (gate with it.runIf / it.skipIf)', () => {
    const offenders = sources.flatMap(({ file, scan }) => scan.conditional.map((hit) => `${file}:${hit.line} ${hit.text}`));
    expect(offenders, 'use it.runIf/it.skipIf so the case is reported as skipped elsewhere, or mark a deliberate exception with `// conditional-registration: <reason>`').toEqual([]);
  });

  it('writes every platform gate in a form the Windows job and the skip check understand', () => {
    const unclassified = sources.flatMap(({ file, scan }) => scan.gates.filter((gate) => gate.kind === 'unclassified').map((gate) => `${file}:${gate.line} ${gate.condition}`));
    expect(unclassified, "gate on process.platform === 'win32' / !== 'win32' (or an isWin alias defined from it)").toEqual([]);
  });

  it('sends every offline file with a Windows-only case to the Windows offline job', () => {
    const windows = windowsOfflineFiles(root);
    expect(windows).toEqual(expect.arrayContaining([
      'tests/claude-endpoint.test.ts', 'tests/format.test.ts', 'tests/intelligence-graphify.test.ts', 'tests/local-control-windows.test.ts',
      'tests/mcp-client.test.ts', 'tests/mcp-shared-server.test.ts', 'tests/native-tool-reliability.test.ts', 'tests/new-session-dialog.test.tsx',
      'tests/pi-startup-compatibility.test.ts', 'tests/process-snapshot.test.ts', 'tests/runtime.test.ts'
    ]));
    for (const { file, scan } of sources) {
      const windowsOnly = scan.gates.some((gate) => gate.kind === 'windows');
      const optIn = /^tests\/(?:e2e\.|smoke\.)|\.integration\.test\.tsx?$/.test(file);
      expect(windows.includes(file), file).toBe((windowsOnly && !optIn) || Object.hasOwn(WINDOWS_ALSO, file));
    }
  });
});
