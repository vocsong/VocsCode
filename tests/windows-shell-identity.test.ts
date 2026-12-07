/**
 * The development Start Menu shortcut is reconciled on every unpackaged start. Rewriting it costs a
 * COM write (about 100 ms) each time, so an identical shortcut is left alone; anything that differs,
 * including fields a replace would clear, is still rewritten.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ appData: '' }));
const shell = vi.hoisted(() => ({ readShortcutLink: vi.fn(), writeShortcutLink: vi.fn(() => true) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => env.appData }, shell }));
vi.mock('node:child_process', () => ({ spawn: vi.fn(() => ({ on: vi.fn() })) }));

import { appIconPath, registerAppUserModelId } from '../src/main/windows-shell-identity';
import type { AppIdentity } from '../src/main/identity';

const root = mkdtempSync(path.join(os.tmpdir(), 'vocs-shell-identity-'));
env.appData = path.join(root, 'appData');
const menu = path.join(env.appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
const appRoot = path.join(root, 'checkout');
const identity: AppIdentity = { userDataDir: path.join(root, 'userData'), appUserModelId: 'dev.vocs.vocscode.dev', shortcutFile: 'Vocs Code (Dev).lnk', displayName: 'Vocs Code (Dev)' };
const lnk = path.join(menu, identity.shortcutFile);
const realPlatform = process.platform;

function written(): Electron.ShortcutDetails {
  return { target: process.execPath, cwd: appRoot, description: identity.displayName, icon: appIconPath(appRoot), iconIndex: 0, appUserModelId: identity.appUserModelId };
}

beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  rmSync(menu, { recursive: true, force: true });
  mkdirSync(menu, { recursive: true });
  shell.readShortcutLink.mockReset();
  shell.writeShortcutLink.mockReset().mockReturnValue(true);
});

afterAll(() => {
  Object.defineProperty(process, 'platform', { value: realPlatform });
  rmSync(root, { recursive: true, force: true });
});

describe('dev Start Menu shortcut', () => {
  it('leaves an identical shortcut alone', () => {
    writeFileSync(lnk, '');
    shell.readShortcutLink.mockReturnValue(written());
    registerAppUserModelId(appRoot, identity, () => undefined);
    expect(shell.writeShortcutLink).not.toHaveBeenCalled();
  });

  it('rewrites a shortcut that points elsewhere or carries fields a replace would clear', () => {
    writeFileSync(lnk, '');
    for (const stale of [{ ...written(), target: 'C:\\other\\electron.exe' }, { ...written(), args: '--inspect' }, { ...written(), iconIndex: 1 }]) {
      shell.readShortcutLink.mockReset().mockReturnValue(stale);
      shell.writeShortcutLink.mockClear();
      registerAppUserModelId(appRoot, identity, () => undefined);
      expect(shell.writeShortcutLink).toHaveBeenCalledWith(lnk, 'replace', written());
    }
  });

  it('creates the shortcut on the first run and rewrites one it cannot read', () => {
    registerAppUserModelId(appRoot, identity, () => undefined);
    expect(shell.writeShortcutLink).toHaveBeenCalledWith(lnk, 'create', written());
    writeFileSync(lnk, '');
    shell.readShortcutLink.mockImplementation(() => {
      throw new Error('not a shortcut');
    });
    shell.writeShortcutLink.mockClear();
    registerAppUserModelId(appRoot, identity, () => undefined);
    expect(shell.writeShortcutLink).toHaveBeenCalledWith(lnk, 'replace', written());
  });
});
