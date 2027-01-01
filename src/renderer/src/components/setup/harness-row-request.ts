/** New Session's "Use a different installation…" opens Settings → Harnesses with that harness's row expanded. */
import { openSettings } from '../../settings-nav';

let requested: string | undefined;

export function openHarnessRow(key: string): void {
  requested = key;
  openSettings('harnesses');
}

/** Only looks, since React can throw a draw away and start over. */
export function peekRequestedHarnessRow(): string | undefined {
  return requested;
}

/** Called once the row is on screen, so a later visit doesn't reopen it, and when Settings is left before that. */
export function clearRequestedHarnessRow(): void {
  requested = undefined;
}
