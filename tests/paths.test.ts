/**
 * The one path identity/containment helper (`src/main/util/paths.ts`), table-tested in both
 * Windows and POSIX forms on every OS, plus the callers whose semantics it replaced.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PiConfigStore } from '../src/main/pi-config';
import { isWithin, pathKey, samePath } from '../src/main/util/paths';

type Row = [root: string, target: string, withRoot: boolean, withoutRoot: boolean, why: string];

const POSIX: Row[] = [
  ['/repo', '/repo/src/a.ts', true, true, 'a descendant'],
  ['/repo', '/repo', true, false, 'the root itself'],
  ['/repo/', '/repo', true, false, 'the root with a trailing separator'],
  ['/repo', '/repo/', true, false, 'the target with a trailing separator'],
  ['/repo', '/repo/..foo', true, true, 'a child whose name starts with two dots'],
  ['/repo', '/repo/..', false, false, 'the parent through ..'],
  ['/repo', '/repo/../other', false, false, 'a sibling through ..'],
  ['/repo', '/repo/src/../../etc', false, false, 'an escape after a descent'],
  ['/repo', '/repo-other/a', false, false, 'a sibling sharing the prefix'],
  ['/repo', '/', false, false, 'the file system root'],
  ['/repo', '/REPO/src', false, false, 'a different case (POSIX is case-sensitive)'],
  ['/', '/anything', true, true, 'below the file system root'],
];

const WIN: Row[] = [
  ['C:\\repo', 'C:\\repo\\src\\a.ts', true, true, 'a descendant'],
  ['C:\\repo', 'C:\\repo', true, false, 'the root itself'],
  ['C:\\repo\\', 'C:\\repo', true, false, 'the root with a trailing separator'],
  ['C:\\repo', 'C:/repo/src', true, true, 'forward slashes'],
  ['C:\\Repo', 'c:\\REPO\\Src', true, true, 'a different case and drive letter case'],
  ['C:\\repo', 'c:\\REPO', true, false, 'the root in another case'],
  ['C:\\repo', 'C:\\repo\\..foo', true, true, 'a child whose name starts with two dots'],
  ['C:\\repo', 'C:\\repo\\..\\other', false, false, 'a sibling through ..'],
  ['C:\\repo', 'C:\\repo-other', false, false, 'a sibling sharing the prefix'],
  ['C:\\repo', 'D:\\repo\\src', false, false, 'a different drive'],
  ['C:\\repo', 'D:\\', false, false, 'another drive root'],
  ['\\\\srv\\share\\repo', '\\\\srv\\share\\repo\\a', true, true, 'a UNC descendant'],
  ['\\\\srv\\share\\repo', '\\\\other\\share\\repo\\a', false, false, 'another UNC server'],
  ['C:\\', 'C:\\anything', true, true, 'below a drive root'],
];

describe('isWithin', () => {
  for (const [platform, rows] of [['linux', POSIX], ['win32', WIN]] as const) {
    describe(platform === 'win32' ? 'Windows paths' : 'POSIX paths', () => {
      it.each(rows)('%s contains %s: %s / %s (%s)', (root, target, withRoot, withoutRoot) => {
        expect(isWithin(root, target, { allowRoot: true, platform })).toBe(withRoot);
        expect(isWithin(root, target, { allowRoot: false, platform })).toBe(withoutRoot);
      });
    });
  }

  it('uses the running platform by default', () => {
    const root = path.join(os.tmpdir(), 'vocs-root');
    expect(isWithin(root, path.join(root, '..foo'), { allowRoot: false })).toBe(true);
    expect(isWithin(root, path.join(root, '..', 'x'), { allowRoot: true })).toBe(false);
  });
});

describe('pathKey and samePath', () => {
  it('folds case and resolves on Windows only', () => {
    expect(pathKey('C:\\Repo\\Src\\..\\', 'win32')).toBe('c:\\repo');
    expect(pathKey('C:/Repo/./x', 'win32')).toBe('c:\\repo\\x');
    expect(pathKey('/Repo/src/../', 'linux')).toBe('/Repo');
    expect(samePath('C:\\Repo', 'c:/repo/', 'win32')).toBe(true);
    expect(samePath('C:\\Repo', 'D:\\Repo', 'win32')).toBe(false);
    expect(samePath('/Repo', '/repo', 'linux')).toBe(false);
    expect(samePath('/repo/a/..', '/repo/', 'linux')).toBe(true);
  });
});

describe('callers keep their root semantics', () => {
  it('the pi agent dir path guard accepts its root and a `..foo` child, never a sibling or parent', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-paths-pi-'));
    try {
      const agentDir = path.join(root, 'agent');
      const store = new PiConfigStore({ env: { PI_CODING_AGENT_DIR: agentDir }, home: root });
      expect(store.resolveAgentPath(agentDir)).toBe(path.resolve(agentDir));
      expect(store.resolveAgentPath(path.join(agentDir, 'skills', 'x', 'SKILL.md'))).toBe(path.resolve(agentDir, 'skills', 'x', 'SKILL.md'));
      // Was refused: `path.relative` gives '..skills', which a `startsWith('..')` check mistook for an escape.
      expect(store.resolveAgentPath(path.join(agentDir, '..skills', 'SKILL.md'))).toBe(path.resolve(agentDir, '..skills', 'SKILL.md'));
      expect(store.resolveAgentPath(path.join(agentDir, '..', 'other'))).toBeNull();
      expect(store.resolveAgentPath(`${agentDir}-other`)).toBeNull();
      expect(store.resolveAgentPath(root)).toBeNull();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
