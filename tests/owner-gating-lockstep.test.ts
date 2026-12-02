/**
 * Desktop ownership is proved twice: ipc.ts checks the sender is the desktop window's main frame,
 * and handlers.ts checks the caller is the `desktop` actor. Each keeps its own classification of
 * which operations need the owner. This inventory fails when a channel is owner-only in one and
 * not the other, which is how three channels drifted (see VocsCode issue 849).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: {}, BrowserWindow: {}, dialog: {}, shell: {}, ipcMain: { handle: vi.fn() } }));

const { frameOwnerRefusal } = await import('../src/main/ipc');
const { desktopOwnerRefusal } = await import('../src/main/handlers');

/** Every request channel in the typed IPC contract. */
function contractChannels(): string[] {
  const source = fs.readFileSync(path.join(process.cwd(), 'src/shared/ipc.ts'), 'utf8');
  const start = source.indexOf('export interface IpcContract {');
  const end = source.indexOf('\n}\n', start);
  expect(start).toBeGreaterThan(-1);
  return [...source.slice(start, end).matchAll(/^ {2}'([^']+)':/gm)].map((m) => m[1]!).sort();
}

// Shared Skills runs its own stricter main-frame and document check in ipc.ts, before the owner set.
const frameOwnerOnly = (channel: string, req: unknown) => frameOwnerRefusal(channel, req) !== undefined || channel.startsWith('sharedSkills:');
const actorOwnerOnly = (channel: string, req: unknown) => desktopOwnerRefusal(channel, req) !== undefined;

describe('desktop owner classification', () => {
  const channels = contractChannels();

  it('reads the whole IPC contract', () => {
    expect(channels.length).toBeGreaterThan(100);
    expect(channels).toEqual(expect.arrayContaining(['sessions:create', 'harness:login', 'desktop:setFocus', 'analytics:refreshPullRequests']));
  });

  it('treats every channel the same at the frame seam and the actor seam', () => {
    const drift = channels.filter((channel) => frameOwnerOnly(channel, undefined) !== actorOwnerOnly(channel, undefined))
      .map((channel) => `${channel}: frame=${frameOwnerOnly(channel, undefined)} actor=${actorOwnerOnly(channel, undefined)}`);
    expect(drift).toEqual([]);
  });

  it('agrees on request-specific intelligence settings', () => {
    const intelligence = { intelligence: { personalMemory: true } };
    expect(frameOwnerOnly('settings:update', intelligence)).toBe(true);
    expect(actorOwnerOnly('settings:update', intelligence)).toBe(true);
    expect(frameOwnerOnly('settings:update', { theme: 'dark' })).toBe(false);
    expect(actorOwnerOnly('settings:update', { theme: 'dark' })).toBe(false);
  });

  it.each(['desktop:setFocus', 'desktop:setVisible', 'analytics:refreshPullRequests', 'pi:firstPromptCommands'])('keeps %s owner-only at both seams', (channel) => {
    expect(frameOwnerRefusal(channel, undefined)).toMatch(/local desktop owner/);
    expect(desktopOwnerRefusal(channel, undefined)).toMatch(/local desktop owner/);
  });
});
