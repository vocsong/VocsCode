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

async function fixture({ external = false, hardLink = true } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-file-policy-'));
  dirs.push(base);
  const root = external ? path.join(base, 'repo') : base;
  if (external) await fs.mkdir(root);
  const userData = path.join(base, 'data');
  await fs.mkdir(userData);
  const registry = createHandlerRegistry({
    settings: {}, sessions: { get: () => ({ cwd: root }) },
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
  vi.spyOn(fs, 'open').mockImplementation(async (p, flags, mode) => {
    const handle = await open(replaceOrdinaryOpen && isOrdinary(p) ? alias : p, flags, mode);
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

it('skips per-tracked-path checks for summary and aggregate diff with an external alias-free store', async () => {
  const f = await fixture({ external: true, hardLink: false });
  const blocks = vi.spyOn(BotPrivateFiles.prototype, 'blocks');
  capture.mockImplementation(async (_bin, args: string[]) => {
    const stdout = args.includes('--show-toplevel') ? f.root : args[0] === 'rev-parse' ? 'main'
      : args[0] === 'ls-tree' || args.includes('--cached') ? 'ordinary.png\0' : '';
    return { stdout, stderr: '', code: 0 };
  });
  await expect(f.invoke('git:summary', {})).resolves.toMatchObject({ isRepo: true, branch: 'main', files: [] });
  await expect(f.invoke('git:diff', {})).resolves.toEqual({ diff: '' });
  expect(blocks).not.toHaveBeenCalled();
});

it('skips per-entry listing checks outside an alias-free store', async () => {
  const f = await fixture({ external: true, hardLink: false });
  const blocks = vi.spyOn(BotPrivateFiles.prototype, 'blocks');
  await expect(f.invoke('fs:list', {})).resolves.toMatchObject([{ name: 'ordinary.png', size: 8 }]);
  expect(blocks).toHaveBeenCalledTimes(1); // The listed directory itself remains checked.
});

it('checks tracked and deleted private paths before delegating to a Git patch command', async () => {
  const f = await fixture();
  const patch = vi.fn(() => { throw new Error('Protected Git content command attempted'); });
  const run = (stdout: string) => ({ stdout, stderr: '', code: 0 });
  capture.mockImplementation(async (_bin, args: string[]) => {
    if (args[0] === 'rev-parse') return run(args.includes('--show-toplevel') ? f.root : 'deadbeef');
    if (args[0] === 'ls-files') return run('ordinary.png\0');
    if (args[0] === 'ls-tree') return run('ordinary.png\0data/bots.json\0');
    if (args[0] === 'diff') return args.includes(':(literal)ordinary.png') ? run('ordinary patch') : patch();
    throw new Error('Unexpected synthetic Git command');
  });
  const denied = { diff: '', error: 'Private file is not available.' };
  await expect(f.invoke('git:summary', {})).resolves.toMatchObject({ files: [], error: denied.error });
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
    if (args[0] === 'ls-files' || args[0] === 'ls-tree') return { stdout: `${tracked}\0`, stderr: '', code: 0 };
    return contentCommand();
  });
  const error = 'Private file is not available.';
  await expect(f.invoke('git:summary', {})).resolves.toMatchObject({ files: [], error });
  await expect(f.invoke('git:diff', {})).resolves.toEqual({ diff: '', error });
  expect(contentCommand).not.toHaveBeenCalled();
  expect(f.deniedBytes).not.toHaveBeenCalled();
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
