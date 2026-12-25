import { execFile } from 'node:child_process';
import type { CompanionLaunch } from '../shared/mac-companion';

type Launch = (file: string, args: string[], callback: (error: Error | null) => void) => unknown;
const open: Launch = (file, args, callback) => execFile(file, args, { timeout: 5000 }, callback);

export async function launchMacCompanion(platform = process.platform, launch = open): Promise<CompanionLaunch> {
  if (platform !== 'darwin') return { ok: false, error: 'Mac app control is available on macOS only.' };
  return new Promise((resolve) => {
    try {
      launch('/usr/bin/open', ['-b', 'ai.freefall.app'], (error) => resolve(error
        ? { ok: false, error: 'Could not open Freefall. Install or start Freefall separately, then try again.' }
        : { ok: true }));
    } catch {
      resolve({ ok: false, error: 'Could not open Freefall. Try opening it directly.' });
    }
  });
}
