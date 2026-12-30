import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BotPrivateFiles } from '../src/main/bots/private-files';
import { createHandlerRegistry, type HandlerDeps } from '../src/main/handlers';

const { capture } = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock('../src/main/runtime', () => ({ runCapture: capture, which: () => null, clearRuntimeProbeCache: vi.fn() }));
vi.mock('../src/main/handlers/account-remote', () => ({ registerAccountRemoteHandlers: vi.fn() }));
vi.mock('../src/main/handlers/app', () => ({ registerAppHandlers: vi.fn() }));
vi.mock('../src/main/handlers/harnesses', () => ({ registerHarnessHandlers: vi.fn() }));
vi.mock('../src/main/handlers/knowledge-terminal', () => ({ registerKnowledgeTerminalHandlers: vi.fn() }));
vi.mock('../src/main/handlers/mcp-cua', () => ({ registerMcpCuaHandlers: vi.fn() }));
vi.mock('../src/main/handlers/sessions', () => ({ registerSessionHandlers: vi.fn() }));
vi.mock('../src/main/handlers/settings-providers', () => ({ registerSettingsProviderHandlers: vi.fn() }));
vi.mock('../src/main/handlers/shared-skills', () => ({ registerSharedSkillHandlers: vi.fn() }));

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  capture.mockReset();
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function fixture({ external = false, hardLink = true, dataName = 'data', inodeZeroDevice, nestedSession = false }: {
  external?: boolean; hardLink?: boolean; dataName?: string; inodeZeroDevice?: 'same' | 'different'; nestedSession?: boolean;
} = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-file-policy-'));
  dirs.push(base);
  const root = external ? path.join(base, 'repo') : base;
  if (external) await fs.mkdir(root);
  const userData = path.join(base, dataName);
  if (userData !== root) await fs.mkdir(userData, { recursive: true });
  const cwd = nestedSession ? path.join(root, 'nested-session') : root;
  if (nestedSession) await fs.mkdir(cwd);
  const registry = createHandlerRegistry({
    settings: {}, sessions: { get: () => ({ cwd }) },
    desktop: { userDataPath: () => userData }, log: vi.fn(), push: vi.fn()
  } as unknown as HandlerDeps);
  // No Bots feature is enabled and no BotStore is created. Protected files are empty metadata fixtures.
  const privateFile = path.join(userData, 'bots.json');
  const tempFile = `${privateFile}.101.202.3.tmp`;
  const alias = path.join(root, 'linked.png');
  const ordinary = path.join(root, 'ordinary.png');
  await fs.writeFile(privateFile, '');
  await fs.writeFile(tempFile, '');
  await fs.truncate(privateFile, 8);
  await fs.truncate(tempFile, 8);
  if (hardLink) await fs.link(tempFile, alias);
  await fs.writeFile(ordinary, 'ordinary');
  // All opens (including aliases or the ordinary control) get a synthetic content boundary.
  // Keep metadata and handle identity real, but never call a byte-reading syscall on these handles.
  const deniedBytes = vi.fn(() => { throw new Error('Private content I/O attempted'); });
  const ordinaryBytes = vi.fn(() => Buffer.from('ordinary'));
  const isOrdinary = (p: unknown) => path.resolve(String(p)) === ordinary;
  const open = fs.open.bind(fs);
  let replaceOrdinaryOpen = false;
  const stat = fs.stat.bind(fs);
  const directoryDevice = (await stat(userData, { bigint: true })).dev;
  const withZeroInode = (value: import('node:fs').BigIntStats) => Object.assign(value, {
    ino: 0n, dev: directoryDevice + (inodeZeroDevice === 'different' ? 1n : 0n)
  });
  if (inodeZeroDevice) {
    vi.spyOn(fs, 'stat').mockImplementation(async (p, options) => options?.bigint && isOrdinary(p)
      ? withZeroInode(await stat(p, { bigint: true })) : stat(p, options));
  }
  vi.spyOn(fs, 'open').mockImplementation(async (p, flags, mode) => {
    const handle = await open(replaceOrdinaryOpen && isOrdinary(p) ? alias : p, flags, mode);
    if (inodeZeroDevice && isOrdinary(p)) {
      const handleStat = handle.stat.bind(handle);
      vi.spyOn(handle, 'stat').mockImplementation(async (options) => options?.bigint
        ? withZeroInode(await handleStat({ bigint: true })) : handleStat(options));
    }
    const bytes = isOrdinary(p) && !replaceOrdinaryOpen ? ordinaryBytes : deniedBytes;
    vi.spyOn(handle, 'read').mockImplementation(async (...[buffer, offset]: unknown[]) => {
      if (!Buffer.isBuffer(buffer)) throw new Error('Expected a bounded preview buffer');
      const count = bytes().copy(buffer, typeof offset === 'number' ? offset : 0);
      return { buffer, bytesRead: count };
    });
    vi.spyOn(handle, 'readFile').mockImplementation(async (options) => options === 'utf8' ? bytes().toString() : bytes());
    return handle;
  });
  vi.spyOn(fs, 'readFile').mockImplementation(async (p, options) => {
    const bytes = isOrdinary(p) ? ordinaryBytes : deniedBytes;
    return options === 'utf8' ? bytes().toString() : bytes();
  });
  return { root, privateFile, tempFile, alias, ordinary, deniedBytes, ordinaryBytes,
    replaceOrdinaryOpen: () => { replaceOrdinaryOpen = true; },
    invoke: (channel: string, input: object, actor: 'user' | 'desktop' = 'user') => registry.invoke(channel, { sessionId: 's_test', ...input }, actor),
    external: (channel: string, p: string) => registry.invoke(channel, { path: p }, 'user') };
}

function realGit(root: string) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '' };
  const run = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' });
  capture.mockImplementation(async (_bin, args: string[], { cwd }: { cwd: string }) => {
    try {
      return { stdout: run(cwd, args), stderr: '', code: 0 };
    } catch (error) {
      const result = error as { stdout: string; stderr: string; status: number | null };
      return { stdout: result.stdout, stderr: result.stderr, code: result.status };
    }
  });
  const git = (...args: string[]) => run(root, args);
  git('init', '-q');
  git('config', 'user.name', 'Git fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  return git;
}

it('keeps the default aggregate rename patch after a staged move and edit', async () => {
  const f = await fixture({ external: true, hardLink: false });
  const git = realGit(f.root);
  const text = 'unchanged line of ordinary text\n'.repeat(12);
  await fs.writeFile(f.ordinary, `${text}old line\n`);
  git('add', '--', 'ordinary.png');
  git('commit', '-qm', 'Seed file');
  git('mv', 'ordinary.png', 'renamed.png');
  await fs.writeFile(path.join(f.root, 'renamed.png'), `${text}new line\n`);
  git('add', '--', 'renamed.png');
  const basePatch = git('diff', '--cached');
  expect(basePatch).toContain('rename from ordinary.png');
  expect(basePatch).toContain('+new line');
  await expect(f.invoke('git:diff', { staged: true })).resolves.toEqual({ diff: basePatch });
  expect(f.deniedBytes).not.toHaveBeenCalled();
});

it('limits a single-file diff and revert to the checked literal path from a subfolder session', async () => {
  const f = await fixture({ external: true, hardLink: false, nestedSession: true });
  const git = realGit(f.root);
  const name = 'literal[1].txt';
  const target = path.join(f.root, name);
  await fs.writeFile(target, 'initial\n');
  git('add', '--', `:(literal)${name}`);
  git('commit', '-qm', 'Seed literal path');
  await fs.writeFile(target, 'edited\n');
  const blocks = vi.spyOn(BotPrivateFiles.prototype, 'blocks');
  await expect(f.invoke('git:diff', { path: name })).resolves.toEqual({ diff: git('diff', 'HEAD', '--', `:(literal)${name}`) });
  await expect(f.invoke('git:revert', { path: name }, 'desktop')).resolves.toEqual({ ok: true });
  expect(git('status', '--porcelain', '--', `:(literal)${name}`)).toBe('');
  expect(blocks.mock.calls.map(([p]) => p)).toEqual([target, target]);
});

it.each([
  ['visible', 'data[local]'], ['ignored', 'data[local]'],
  ['visible', 'data'], ['ignored', 'data'], ['visible', '.'],
  ['visible', 'Data'], ['ignored', 'Data'],
  ['visible', 'AppData/Roaming/Vocs Code'], ['ignored', 'AppData/Roaming/Vocs Code']
])('stages and commits ordinary files with %s userData at %s', async (visibility, dataName) => {
  const f = await fixture({ hardLink: false, dataName });
  const git = realGit(f.root);
  const ignored = visibility === 'ignored';
  if (ignored) {
    const [parent] = dataName.split('/');
    await fs.writeFile(path.join(f.root, '.gitignore'), `/${parent?.replaceAll('[', '\\[')}/\n`);
    expect(git('check-ignore', '--', `${dataName}/bots.json`).trim()).toBe(`${dataName}/bots.json`);
  }
  const firstFiles = ignored ? ['.gitignore', 'ordinary.png'] : ['ordinary.png'];
  const initial = await f.invoke('git:initialCommit', { message: 'Initial commit' }, 'desktop');
  const initialFiles = (initial as { ok: boolean }).ok ? git('ls-tree', '--name-only', '-r', 'HEAD').trim().split('\n') : [];
  expect({ initial, initialFiles }).toMatchObject({ initial: { ok: true }, initialFiles: firstFiles });
  await fs.writeFile(f.ordinary, 'edited ordinary text\n');
  await expect(f.invoke('git:stageAll', {}, 'desktop')).resolves.toEqual({ ok: true });
  expect(git('diff', '--cached', '--name-only').trim()).toBe('ordinary.png');
  await fs.writeFile(path.join(f.root, 'added.txt'), 'added text\n');
  await expect(f.invoke('git:commit', { message: 'Commit changes' }, 'desktop')).resolves.toMatchObject({ ok: true });
  expect(git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD').trim().split('\n')).toEqual(['added.txt', 'ordinary.png']);
  expect(git('ls-files').trim().split('\n')).toEqual([...firstFiles.slice(0, -1), 'added.txt', 'ordinary.png']);
  expect(f.deniedBytes).not.toHaveBeenCalled();
});

function truncateGitStatus() {
  const realCapture = capture.getMockImplementation();
  capture.mockImplementation(async (...args: unknown[]) => {
    const [, argv] = args as [string, string[]];
    if (argv[0] === 'status') return { stdout: '?? ordinary.png\0?? partial', stderr: '', code: 0, truncated: true };
    return realCapture?.(...args);
  });
}

it.each([false, true])('keeps the last good copy, a damaged file and their temporary files as private as the store (truncated status: %s)', async (truncated) => {
  const f = await fixture({ hardLink: false, dataName: 'Data' });
  const git = realGit(f.root);
  const names = ['bots.json.last-good.tmp', 'bots.json.last-good.tmp.101.202.3.tmp', 'bots.json.damaged-1798650000000.tmp'];
  for (const name of names) {
    await fs.writeFile(path.join(f.root, 'Data', name), '');
    await expect(f.invoke('fs:read', { path: `Data/${name}` })).resolves.toEqual({ content: '', truncated: false, readOnly: true });
  }
  if (truncated) truncateGitStatus();
  await expect(f.invoke('git:stageAll', {}, 'desktop')).resolves.toEqual({ ok: true });
  expect(git('ls-files').trim()).toBe('ordinary.png');
  expect(f.deniedBytes).not.toHaveBeenCalled();
});

it.each([false, true])('uses exclusions on truncated status and refuses an already staged store path (%s)', async (stagedPrivate) => {
  const f = await fixture({ hardLink: false, dataName: 'Data' });
  const git = realGit(f.root);
  if (stagedPrivate) git('add', '--', 'Data/bots.json');
  truncateGitStatus();
  const blocks = vi.spyOn(BotPrivateFiles.prototype, 'blocks');
  await expect(f.invoke('git:stageAll', {}, 'desktop')).resolves.toEqual(stagedPrivate
    ? { ok: false, error: 'Private file is not available.' }
    : { ok: true });
  expect(git('ls-files').trim()).toBe(stagedPrivate ? 'Data/bots.json' : 'ordinary.png');
  expect(blocks).not.toHaveBeenCalled();
});

it('refuses staging on truncated status when the store has a hard link', async () => {
  const f = await fixture({ external: true });
  const git = realGit(f.root);
  truncateGitStatus();
  await expect(f.invoke('git:stageAll', {}, 'desktop')).resolves.toEqual({ ok: false, error: 'Private file is not available.' });
  expect(git('ls-files')).toBe('');
  expect(capture.mock.calls.some(([, args]) => args[0] === 'add')).toBe(false);
});

it('allows staging on truncated status when the store directory is missing', async () => {
  const f = await fixture({ hardLink: false });
  await fs.rm(path.dirname(f.privateFile), { recursive: true });
  const git = realGit(f.root);
  truncateGitStatus();
  await expect(f.invoke('git:stageAll', {}, 'desktop')).resolves.toEqual({ ok: true });
  expect(git('ls-files').trim()).toBe('ordinary.png');
});

it('commits the existing index when Git add fails', async () => {
  const f = await fixture({ hardLink: false });
  const git = realGit(f.root);
  git('commit', '--allow-empty', '-qm', 'Seed HEAD');
  git('add', '--', 'ordinary.png');
  await fs.writeFile(path.join(f.root, 'unreadable.txt'), 'not staged');
  const realCapture = capture.getMockImplementation();
  capture.mockImplementation(async (...args: unknown[]) => {
    const [, argv] = args as [string, string[]];
    if (argv[0] === 'add') return { stdout: '', stderr: 'fatal: adding files failed', code: 1 };
    return realCapture?.(...args);
  });
  await expect(f.invoke('git:commit', { message: 'Commit staged file' }, 'desktop')).resolves.toMatchObject({ ok: true });
  expect(git('ls-tree', '--name-only', '-r', 'HEAD').trim()).toBe('ordinary.png');
  expect(git('status', '--porcelain').trim()).toMatch(/\?\? unreadable\.txt/);
});

it('refuses to stage or preview a changed tracked alias without delegating a content command', async () => {
  const f = await fixture({ external: true, hardLink: false });
  const git = realGit(f.root);
  await fs.writeFile(f.alias, 'ordinary tracked text\n');
  git('add', '--', 'linked.png');
  git('commit', '-qm', 'Seed tracked path');
  await fs.rm(f.alias);
  await fs.link(f.tempFile, f.alias);
  const realCapture = capture.getMockImplementation();
  const contentCommand = vi.fn(() => { throw new Error('Protected Git content command attempted'); });
  capture.mockImplementation(async (...args: unknown[]) => {
    const [, argv] = args as [string, string[]];
    if (argv[0] === 'add' || (argv[0] === 'diff' && !argv.includes('--name-status'))) return contentCommand();
    return realCapture?.(...args);
  });
  capture.mockClear();
  const error = 'Private file is not available.';
  const stage = await f.invoke('git:stageAll', {}, 'desktop');
  const diff = await f.invoke('git:diff', {});
  expect({ stage, diff, stageProbedStatus: capture.mock.calls.some(([, args]) => args[0] === 'status') })
    .toEqual({ stage: { ok: false, error }, diff: { diff: '', error }, stageProbedStatus: true });
  expect(contentCommand).not.toHaveBeenCalled();
  expect(f.deniedBytes).not.toHaveBeenCalled();
});

it.each([
  ['fs:read', 'data/../data/bots.json', { content: '', truncated: false, readOnly: true }],
  ['fs:read', 'data/bots.json.101.202.3.tmp', { content: '', truncated: false, readOnly: true }],
  ['fs:readImage', 'linked.png', null]
])('denies %s for %s before reading content', async (channel, target, denial) => {
  const f = await fixture();
  const result = await Promise.allSettled([f.invoke(channel, { path: target })]);
  expect({ result, reads: f.deniedBytes.mock.calls.length }).toEqual({ result: [{ status: 'fulfilled', value: denial }], reads: 0 });
  expect(await f.invoke(channel, { path: 'ordinary.png' })).toMatchObject(channel === 'fs:read' ? { content: 'ordinary' } : { data: 'b3JkaW5hcnk=' });
  expect(f.ordinaryBytes).toHaveBeenCalled();
});

it('denies external text and image previews before reading content', async () => {
  const f = await fixture();
  const [text, image] = await Promise.allSettled([f.external('fs:readExternal', f.privateFile), f.external('fs:readImageExternal', f.alias)]);
  expect({ text, image, reads: f.deniedBytes.mock.calls.length }).toEqual({ text: { status: 'rejected', reason: new Error('Private file is not available.') }, image: { status: 'fulfilled', value: null }, reads: 0 });
  await expect(f.external('fs:readExternal', f.ordinary)).resolves.toMatchObject({ content: 'ordinary' });
  await expect(f.external('fs:readImageExternal', f.ordinary)).resolves.toMatchObject({ data: 'b3JkaW5hcnk=' });
});

it('reads an inode-zero open file only when both path and handle are off the store device', async () => {
  const same = await fixture({ inodeZeroDevice: 'same' });
  await expect(same.invoke('fs:read', { path: 'ordinary.png' })).resolves.toMatchObject({ content: '', readOnly: true });
  expect(same.ordinaryBytes).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  const different = await fixture({ inodeZeroDevice: 'different' });
  await expect(different.invoke('fs:read', { path: 'ordinary.png' })).resolves.toMatchObject({ content: 'ordinary' });
  expect(different.ordinaryBytes).toHaveBeenCalledOnce();
  expect(different.deniedBytes).not.toHaveBeenCalled();
});

it.each(['ELOOP', 'EACCES'])('handles %s without authorizing a content read', async (code) => {
  const f = await fixture({ hardLink: false });
  const git = realGit(f.root);
  git('commit', '--allow-empty', '-qm', 'Seed HEAD');
  const policy = new BotPrivateFiles(path.dirname(f.privateFile));
  const stat = fs.stat.bind(fs);
  const opened = await stat(f.ordinary, { bigint: true });
  vi.spyOn(fs, 'stat').mockImplementation(async (target, options) => {
    if (path.resolve(String(target)) === f.ordinary) throw Object.assign(new Error(code), { code });
    return stat(target, options);
  });
  const summary = await f.invoke('git:summary', {});
  const commit = await f.invoke('git:commit', { message: 'Commit ordinary changes' }, 'desktop');
  expect({ summary, commit }).toMatchObject(code === 'ELOOP'
    ? { summary: { files: [{ path: 'ordinary.png', additions: undefined }] }, commit: { ok: true } }
    : { summary: { files: [] }, commit: { ok: false, output: 'Private file is not available.' } });
  expect(await policy.blocks(f.ordinary, opened)).toBe(true);
  expect(f.ordinaryBytes).not.toHaveBeenCalled();
  expect(f.deniedBytes).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')('lists and commits a self-looping symlink without reading its target', async () => {
  const f = await fixture({ hardLink: false });
  const git = realGit(f.root);
  await fs.symlink('loop', path.join(f.root, 'loop'));
  const summary = await f.invoke('git:summary', {});
  const commit = await f.invoke('git:commit', { message: 'Commit loop' }, 'desktop');
  expect({ summary, commit }).toMatchObject({
    summary: { files: expect.arrayContaining([expect.objectContaining({ path: 'loop', additions: undefined })]) },
    commit: { ok: true }
  });
  expect(git('ls-tree', 'HEAD', 'loop')).toMatch(/^120000 blob /);
  expect(f.deniedBytes).not.toHaveBeenCalled();
});

it('checks the opened identity even when the path passed the earlier metadata check', async () => {
  const f = await fixture();
  f.replaceOrdinaryOpen();
  await expect(f.invoke('fs:read', { path: 'ordinary.png' })).resolves.toEqual({ content: '', truncated: false, readOnly: true });
  await expect(f.invoke('fs:readImage', { path: 'ordinary.png' })).resolves.toBeNull();
  await expect(f.external('fs:readExternal', f.ordinary)).rejects.toThrow('Private file is not available.');
  await expect(f.external('fs:readImageExternal', f.ordinary)).resolves.toBeNull();
  expect(f.deniedBytes).not.toHaveBeenCalled();
});

it('omits reserved file entries, including through a directory alias, and refuses writes', async () => {
  const f = await fixture();
  await fs.symlink(path.dirname(f.privateFile), path.join(f.root, 'linked-data'), process.platform === 'win32' ? 'junction' : 'dir');
  await expect(f.invoke('fs:read', { path: 'linked-data/bots.json' })).resolves.toEqual({ content: '', truncated: false, readOnly: true });
  await expect(f.invoke('fs:list', { relPath: 'linked-data' })).resolves.toEqual([]);
  await expect(f.invoke('fs:search', { query: 'bots.json' })).resolves.toEqual([]);
  await expect(f.invoke('fs:resolve', { path: 'linked.png' })).resolves.toEqual({ status: 'missing' });
  await expect(f.invoke('fs:writeText', { path: 'linked-data/bots.json', content: 'no', expectedContent: '' }, 'desktop')).rejects.toThrow('Private file is not available.');
  expect(f.deniedBytes).not.toHaveBeenCalled();
});

it('checks only changed paths for summary and aggregate diff', async () => {
  const f = await fixture({ external: true }); // An existing hard link disables the old fast path.
  const git = realGit(f.root);
  await fs.writeFile(path.join(f.root, '.gitignore'), 'linked.png\n');
  await fs.writeFile(path.join(f.root, 'changed.txt'), 'old\n');
  git('add', '-A');
  git('commit', '-qm', 'Seed files');
  await fs.writeFile(path.join(f.root, 'changed.txt'), 'new text\n');
  const blocks = vi.spyOn(BotPrivateFiles.prototype, 'blocks');
  const basePatch = git('diff', 'HEAD');
  const summary = await f.invoke('git:summary', {});
  const summaryPaths = blocks.mock.calls.map(([target]) => path.basename(target));
  blocks.mockClear();
  const diff = await f.invoke('git:diff', {});
  expect({ summaryPaths, diffPaths: blocks.mock.calls.map(([target]) => path.basename(target)) })
    .toEqual({ summaryPaths: ['changed.txt'], diffPaths: ['changed.txt'] });
  expect(summary).toMatchObject({ isRepo: true, files: [{ path: 'changed.txt', additions: 1, deletions: 1 }] });
  expect(diff).toEqual({ diff: basePatch });
});

it('skips per-entry listing checks outside an alias-free store', async () => {
  const f = await fixture({ external: true, hardLink: false });
  const blocks = vi.spyOn(BotPrivateFiles.prototype, 'blocks');
  await expect(f.invoke('fs:list', {})).resolves.toMatchObject([{ name: 'ordinary.png', size: 8 }]);
  expect(blocks).toHaveBeenCalledTimes(1); // The listed directory itself remains checked.
});

it.each([
  [{ timedOut: true }, 'git diff timed out — the changes are too large to render here. Use the terminal for the full diff.'],
  [{ truncated: true }, 'Diff output was truncated; select a file or narrow the change.']
])('returns the patch error for an incomplete name-status listing %j', async (flags, error) => {
  const f = await fixture();
  const patch = vi.fn(() => { throw new Error('Patch must not run with an incomplete path listing'); });
  capture.mockImplementation(async (_bin, args: string[]) => {
    if (args.includes('--show-toplevel')) return { stdout: f.root, stderr: '', code: 0 };
    if (args.includes('--name-status')) return { stdout: 'M\0ordinary.png', stderr: '', code: null, ...flags };
    return patch();
  });
  await expect(f.invoke('git:diff', {})).resolves.toEqual({ diff: '', error });
  expect(patch).not.toHaveBeenCalled();
});

it.each(['D\0data/bots.json\0', 'R090\0data/bots.json\0ordinary.png\0', 'C100\0ordinary.png\0data/bots.json\0'])('checks every path in name-status %j before delegating to a Git patch command', async (names) => {
  const f = await fixture();
  const patch = vi.fn(() => { throw new Error('Protected Git content command attempted'); });
  const run = (stdout: string) => ({ stdout, stderr: '', code: 0 });
  capture.mockImplementation(async (_bin, args: string[]) => {
    if (args[0] === 'rev-parse') return run(args.includes('--show-toplevel') ? f.root : 'deadbeef');
    if (args[0] === 'ls-files') return run('ordinary.png\0');
    if (args[0] === 'diff' && args.includes('--name-status')) return run(names);
    if (args[0] === 'diff') return args.includes(':(literal)ordinary.png') ? run('ordinary patch') : patch();
    throw new Error('Unexpected synthetic Git command');
  });
  const denied = { diff: '', error: 'Private file is not available.' };
  await expect(f.invoke('git:diff', { path: 'data/bots.json', staged: true })).resolves.toEqual(denied);
  await expect(f.invoke('git:diff', {})).resolves.toEqual(denied);
  await expect(f.invoke('git:diff', { path: 'ordinary.png' })).resolves.toEqual({ diff: 'ordinary patch' });
  expect(patch).not.toHaveBeenCalled();
  expect(f.deniedBytes).not.toHaveBeenCalled();
});

it.each(['hard link', 'directory alias'])('denies a tracked %s to a private file outside the repo', async (kind) => {
  const f = await fixture({ external: true, hardLink: kind === 'hard link' });
  const tracked = kind === 'hard link' ? 'linked.png' : 'nested/linked-data/bots.json';
  if (kind === 'hard link') {
    expect((await fs.stat(f.tempFile)).nlink).toBe(2);
    await expect(f.invoke('fs:list', {})).resolves.toMatchObject([{ name: 'ordinary.png' }]);
  } else {
    const nested = path.join(f.root, 'nested');
    await fs.mkdir(nested);
    await fs.symlink(path.dirname(f.privateFile), path.join(nested, 'linked-data'), process.platform === 'win32' ? 'junction' : 'dir');
  }
  const contentCommand = vi.fn(() => { throw new Error('Protected Git content command attempted'); });
  capture.mockImplementation(async (_bin, args: string[]) => {
    if (args[0] === 'rev-parse') return { stdout: args.includes('--show-toplevel') ? f.root : 'main', stderr: '', code: 0 };
    if (args[0] === 'status') return { stdout: ` M ${tracked}\0`, stderr: '', code: 0 };
    if (args[0] === 'rev-list' || args.includes('--numstat')) return { stdout: '', stderr: '', code: 0 };
    if (args.includes('--name-status')) return { stdout: `M\0${tracked}\0`, stderr: '', code: 0 };
    return contentCommand();
  });
  const error = 'Private file is not available.';
  await expect(f.invoke('git:summary', {})).resolves.toMatchObject({ isRepo: true, files: [] });
  await expect(f.invoke('git:diff', {})).resolves.toEqual({ diff: '', error });
  expect(contentCommand).not.toHaveBeenCalled();
  expect(f.deniedBytes).not.toHaveBeenCalled();
});

it.each([1, 0])('uses HEAD verification exit %s for a localized diff error', async (headCode) => {
  const f = await fixture({ hardLink: false });
  const stderr = "fatal: Mehrdeutiges Argument 'HEAD'";
  const run = (stdout: string, code = 0, err = '') => ({ stdout, stderr: err, code });
  capture.mockImplementation(async (_bin, args: string[]) => {
    if (args.includes('--show-toplevel')) return run(f.root);
    if (args.join(' ') === 'rev-parse --verify --quiet HEAD') return run(headCode === 0 ? 'deadbeef' : '', headCode);
    if (args[0] === 'diff') return run('', 128, stderr);
    if (args[0] === 'ls-files') return run('ordinary.png\0');
    throw new Error('Unexpected synthetic Git command');
  });
  await expect(f.invoke('git:diff', {})).resolves.toEqual(headCode === 1
    ? { diff: expect.stringContaining('+ordinary') }
    : { diff: '', error: `git diff failed: ${stderr}` });
});

it('checks individual and aggregate Git previews before untracked file reads', async () => {
  const f = await fixture();
  const run = (stdout: string, code = 0) => ({ stdout, stderr: '', code });
  capture.mockImplementation(async (_bin, args: string[]) => {
    if (args[0] === 'rev-parse') return args.includes('--show-toplevel') ? run(f.root) : run('', 1);
    if (args[0] === 'ls-files' && args.includes('--others')) return run(['data/bots.json', 'linked.png', 'ordinary.png', ''].join(args.includes('-z') ? '\0' : '\n'));
    if (args[0] === 'ls-files') return run('', args.includes('--error-unmatch') ? 1 : 0);
    if (args[0] === 'diff') return run('');
    throw new Error('Unexpected synthetic Git command');
  });
  const individual = await f.invoke('git:diff', { path: 'linked.png' });
  const aggregate = await f.invoke('git:diff', {});
  expect({ individual, aggregate, reads: f.deniedBytes.mock.calls.length }).toMatchObject({ individual: { diff: '', error: 'Private file is not available.' }, aggregate: { diff: expect.stringContaining('+ordinary') }, reads: 0 });
  await expect(f.invoke('git:diff', { path: 'ordinary.png' })).resolves.toMatchObject({ diff: expect.stringContaining('+ordinary') });
});
