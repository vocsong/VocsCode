import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tryVocsExplorer } from '../src/main/file-manager';
import { registerIpc, type IpcDeps } from '../src/main/ipc';

const shell = vi.hoisted(() => ({ openPath: vi.fn(), showItemInFolder: vi.fn() }));
const spawn = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ app: {}, dialog: {}, BrowserWindow: {}, shell, ipcMain: { handle: vi.fn() } }));
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawn }));

const platform = process.platform;
const local = 'C:\\Users\\Test User\\AppData\\Local';
const explorer = `${local}\\Programs\\vocs-win-tools\\vocs-explorer.exe`;
const cwd = process.cwd();

function registry() {
  return registerIpc({ sessions: { get: () => ({ id: 's_test', cwd, config: {} }) }, log: vi.fn() } as unknown as IpcDeps);
}

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  vi.stubEnv('LOCALAPPDATA', local);
  spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  });
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it('opens session folders in the installed Vocs Explorer but leaves documents to the OS', async () => {
  const ipc = registry();
  await ipc.invoke('app:openPath', { sessionId: 's_test', path: cwd });
  await ipc.invoke('app:openPath', { sessionId: 's_test', path: 'README.md' });
  expect(spawn).toHaveBeenCalledExactlyOnceWith(explorer, [cwd], expect.objectContaining({ shell: false }));
  expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(path.join(cwd, 'README.md'));
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
});

it('selects a runnable file as one literal argument, never as the program to run', async () => {
  const file = 'G:\\Builds & Releases\\run (1).exe';
  expect(await tryVocsExplorer(file, 'select')).toBe(true);
  expect(spawn).toHaveBeenCalledExactlyOnceWith(explorer, ['--select', file], expect.objectContaining({
    cwd: path.win32.dirname(explorer), shell: false, detached: true, stdio: 'ignore'
  }));
});

function failedLaunch() {
  const child = new EventEmitter();
  queueMicrotask(() => child.emit('error', new Error('ENOENT')));
  return child;
}

it.each(['installed', 'missing'])('reveals through app:showInFolder with Vocs Explorer %s', async (installation) => {
  // The synthetic Windows path must pass the handler's existence check on every host.
  const file = 'G:\\Builds & Releases\\run (1).exe';
  const existing = await fs.stat('README.md');
  vi.spyOn(fs, 'stat').mockResolvedValueOnce(existing);
  if (installation === 'missing') spawn.mockImplementationOnce(failedLaunch);
  const result = await registry().invoke('app:showInFolder', { sessionId: 's_test', path: file });
  expect(result).toEqual({ ok: true });
  expect(spawn).toHaveBeenCalledExactlyOnceWith(explorer, ['--select', path.resolve(file)], expect.objectContaining({ shell: false }));
  if (installation === 'missing') expect(shell.showItemInFolder).toHaveBeenCalledExactlyOnceWith(path.resolve(file));
  else expect(shell.showItemInFolder).not.toHaveBeenCalled();
  expect(shell.openPath).not.toHaveBeenCalled();
});

it('falls back exactly once when the Windows installation is missing or cannot start', async () => {
  spawn.mockImplementationOnce(failedLaunch);
  await registry().invoke('app:openPath', { sessionId: 's_test', path: cwd });
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(cwd);
  expect(shell.showItemInFolder).not.toHaveBeenCalled();
});

it('keeps native handling outside Windows, without a trusted install root or for expandable paths', async () => {
  expect(await tryVocsExplorer('C:\\Builds\\%TEMP%\\run.exe', 'select')).toBe(false);
  vi.stubEnv('LOCALAPPDATA', '.');
  expect(await tryVocsExplorer('C:\\Builds\\run.exe', 'select')).toBe(false);
  vi.stubEnv('LOCALAPPDATA', local);
  Object.defineProperty(process, 'platform', { value: 'linux' });
  await registry().invoke('app:openPath', { sessionId: 's_test', path: cwd });
  expect(shell.openPath).toHaveBeenCalledExactlyOnceWith(cwd);
  expect(spawn).not.toHaveBeenCalled();
});
