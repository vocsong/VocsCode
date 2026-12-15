import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ModelInfo } from '../../src/shared/types';

/** Isolated Pi RPC peer. No live credentials or provider: prompts only go to a test-owned loopback server. */
export async function offlinePi(userData: string, models: ModelInfo[], port?: number) {
  const profile = path.join(userData, 'pi');
  await fs.mkdir(profile, { recursive: true });
  await fs.writeFile(path.join(profile, 'auth.json'), JSON.stringify({ fixture: { type: 'offline' } }));
  const rows = models.map(m => ({
    ...m, name: m.displayName, input: m.supportsImages ? ['text', 'image'] : ['text'], reasoning: !!m.supportedEfforts,
    thinkingLevelMap: m.supportedEfforts && Object.fromEntries(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(l => [l, m.supportedEfforts?.some(level => level === l) ? l : null]))
  }));
  const config = path.join(profile, 'offline.json');
  await fs.writeFile(config, JSON.stringify({ models: rows, port }));
  const script = path.resolve(__dirname, '../fixtures/offline-pi.cjs');
  const windows = process.platform === 'win32';
  const shim = path.join(profile, windows ? 'pi.cmd' : 'pi');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await fs.writeFile(shim, windows
    ? `@echo off\r\n"${process.execPath}" "${script}" "${config}" %1\r\n`
    : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} ${quote(config)} "$@"\n`, { mode: 0o755 });
  return { pi: shim };
}
