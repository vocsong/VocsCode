import { promises as fs } from 'node:fs';
import * as git from '../src/main/git';
import { afterEach, expect, it, vi } from 'vitest';
import { createHandlerRegistry } from '../src/main/handlers';
import type { HandlerDeps } from '../src/main/handlers/context';
import { defaultSettings } from '../src/main/settings';
import type { SessionMeta } from '../src/shared/types';
import * as runtime from '../src/main/runtime';
import * as mcp from '../src/main/mcp';
import * as spawn from '../src/main/harness/spawn';

function fixture() {
  const row = { id: 'fixture-session', cwd: '', config: { projectRoot: '', harness: 'native' } } as SessionMeta;
  const refused = async () => { throw new Error('Unexpected effect'); };
  const runGit = vi.spyOn(runtime, 'runCapture').mockImplementation(refused);
  const createPr = vi.spyOn(git, 'gitCreatePr').mockImplementation(refused);
  const findExecutable = vi.spyOn(runtime, 'which').mockReturnValue('fixture');
  const launch = vi.spyOn(spawn, 'spawnTool').mockImplementation(() => { throw new Error('Unexpected process launch'); });
  const inspect = vi.spyOn(mcp, 'inspectServer').mockImplementation(refused);
  const disk = ['writeFile', 'rename', 'mkdir', 'open', 'readFile', 'readdir', 'realpath', 'stat', 'lstat'] as const;
  const effects = vi.fn(refused);
  const diskSpies = disk.map((key) => vi.spyOn(fs, key).mockImplementation(refused));
  const registry = createHandlerRegistry({
    sessions: { get: (id: string) => id === row.id ? row : undefined, list: () => [row], sessionPrRefs: effects },
    settings: { get: defaultSettings, update: effects },
    desktop: { userDataPath: () => 'fixture', openPath: effects, showItemInFolder: effects },
    gitnexusIndexer: { index: effects }, knowledge: new Proxy({}, { get: () => effects }), log: vi.fn()
  } as unknown as HandlerDeps);
  return { invoke: (channel: string, input: object) => registry.invoke(channel, input, 'desktop'), row,
    assertNoEffects: () => {
      for (const spy of [runGit, createPr, findExecutable, launch, inspect, effects, ...diskSpies]) expect(spy).not.toHaveBeenCalled();
    } };
}

afterEach(() => vi.restoreAllMocks());

it('does not use an empty workspace or treat it as a known folder', async () => {
  const { invoke, row, assertNoEffects } = fixture();
  await expect(invoke('fs:list', { sessionId: row.id })).rejects.toThrow(/workspace/i);
  await expect(invoke('git:folderBranch', { projectRoot: '' })).resolves.toEqual({});
  assertNoEffects();
});

it('requires handler modules to resolve session metadata through the shared gate', async () => {
  const dir = new URL('../src/main/handlers/', import.meta.url);
  for (const file of (await fs.readdir(dir)).filter((name) => name.endsWith('.ts'))) {
    expect(await fs.readFile(new URL(file, dir), 'utf8'), file).not.toMatch(/\bsessions\s*\.\s*get\s*\(/);
  }
});
