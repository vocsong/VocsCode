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

const routes = {
  'git:summary': {}, 'git:diff': { path: 'fixture.txt', staged: false }, 'git:revert': { path: 'fixture.txt' }, 'git:stageAll': {},
  'git:commit': { message: 'Fixture commit' }, 'git:pr': { base: 'main' }, 'git:merge': { base: 'main' }, 'git:branches': {},
  'git:mergeCard': { itemId: 'merge_1', action: 'dismiss' },
  'git:mergePreview': { url: 'https://github.com/o/r/pull/7' },
  'git:mergePullRequest': { url: 'https://github.com/o/r/pull/7', method: 'SQUASH', head: 'a'.repeat(40), base: 'main', title: 'Merge', body: '' },
  'git:worktrees': {}, 'git:checkout': { branch: 'fixture' }, 'git:branchesOverview': {}, 'git:setupStatus': {}, 'git:init': {},
  'git:initialCommit': { message: 'Fixture commit' }, 'git:setRemote': { url: 'https://example.invalid/repo' }, 'git:push': {},
  'git:createGitHubRepo': { name: 'fixture', private: true }, 'git:setIdentity': { name: 'Fixture', email: 'fixture@example.invalid' },
  'git:githubIdentity': {}, 'git:deleteBranch': { branch: 'fixture' }, 'git:updateBranch': { branch: 'fixture' },
  'git:removeWorktree': { path: 'fixture' }, 'git:pruneWorktrees': {}, 'git:fetchPrune': {}, 'git:pullRequests': {},
  'git:pullRequest': { url: 'https://github.com/fixture/fixture/pull/1' }, 'git:issues': {}, 'git:issueComments': { number: 1 }, 'git:prComments': { number: 1 },
  'fs:resolve': { path: 'fixture.txt' }, 'fs:list': { relPath: '' }, 'fs:search': { query: 'fixture' }, 'fs:read': { path: 'fixture.txt' },
  'fs:readImage': { path: 'fixture.png' }, 'fs:writeText': { path: 'fixture.txt', content: 'new', expectedContent: 'old' },
  'app:openPath': { path: 'fixture.txt' }, 'app:openInEditor': { path: 'fixture.txt' }, 'app:openLocalDocument': { path: 'fixture.html' },
  'app:showInFolder': { path: 'fixture.txt' }, 'mcp:project': {}, 'mcp:project:save': { servers: [] }, 'mcp:project:state': { patch: {} },
  'mcp:project:index': {}, 'mcp:export': {},
  'mcp:inspect': { def: { id: 'fixture', transport: 'stdio', command: 'fixture' } },
  'mcp:import': { to: 'project', servers: [{ id: 'fixture', transport: 'stdio', command: 'fixture' }] },
  'knowledge:view': {}, 'knowledge:create': {}, 'knowledge:read': { id: 'fixture' }, 'knowledge:search': { q: 'fixture' },
  'knowledge:review': { id: 'fixture', action: 'accept' }, 'knowledge:reviewAll': {}, 'knowledge:generate': { mode: 'bootstrap' },
  'knowledge:publish': { ids: ['fixture'] }, 'knowledge:graph': {}, 'knowledge:delete': { id: 'fixture' }
};

function fixture(managed = true) {
  const row = { id: 'fixture-session', cwd: '', config: { projectRoot: '', harness: 'native' },
    ...(managed ? { managed: { version: 1, botId: 'fixture', jobId: 'fixture', runner: 'scripted' } } : {}) } as SessionMeta;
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

it.each(Object.entries(routes))('refuses managed workspace dispatch at %s before effects', async (channel, input) => {
  const { invoke, row, assertNoEffects } = fixture();
  // allSettled also checks the effect boundary if a downstream guard eventually refuses.
  const [result] = await Promise.allSettled([invoke(channel, { ...input, sessionId: row.id })]);
  assertNoEffects();
  expect(result).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/managed by Vocs Bots/i) }) });
});

it('does not use an empty workspace or treat it as a known folder', async () => {
  const { invoke, row, assertNoEffects } = fixture(false);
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
