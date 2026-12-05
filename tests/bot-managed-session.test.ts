import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createHandlerRegistry } from '../src/main/handlers';
import { SessionManager } from '../src/main/session-manager';
import { defaultSettings } from '../src/main/settings';
import { SessionStore } from '../src/main/store';
import type { HandlerDeps } from '../src/main/handlers/context';
import type { SessionMeta } from '../src/shared/types';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
async function rootDir() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-managed-'));
  roots.push(root);
  return root;
}
async function open(root: string, ...composition: unknown[]) {
  const store = new SessionStore(root);
  await store.load();
  const settings = { get: () => defaultSettings() } as HandlerDeps['settings'];
  const log = vi.fn();
  const pushEvent = vi.fn();
  const sessions = new SessionManager({ store, settings, log, pushEvent, pushSessions: vi.fn() } as unknown as ConstructorParameters<typeof SessionManager>[0]);
  // Reflect keeps this regression executable against the pre-admission registry too.
  const registry = Reflect.apply(createHandlerRegistry, undefined, [{ settings, sessions, log, push: vi.fn(), desktop: { userDataPath: () => root } }, ...composition]) as ReturnType<typeof createHandlerRegistry>;
  const invoke = (channel: string, request?: unknown) => registry.invoke(channel, request, 'desktop');
  return { store, sessions, invoke, registry, pushEvent };
}

it('refuses generic history for a reserved identity with missing provenance after restart', async () => {
  const root = await rootDir();
  const id = 'managed_4bb2478e-93ce-4d5a-aee1-98042184f994';
  // Write a deliberately incomplete on-disk row, not an ordinary creation request.
  await fs.writeFile(path.join(root, 'sessions.json'), JSON.stringify([{ id, title: 'Fixture', status: 'idle' } satisfies Partial<SessionMeta>]));
  const { invoke } = await open(root);
  await expect(invoke('bots:status')).resolves.toEqual({ enabled: false });
  await expect(invoke('sessions:transcript', { id })).rejects.toThrow(/managed by Vocs Bots/i);
});
