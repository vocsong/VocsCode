/** New Session's "Use a different installation…" opens Settings → Harnesses with that harness's row expanded. */
import { openSettings } from '../../settings-nav';

let requested: string | undefined;

export function openHarnessRow(key: string): void {
  requested = key;
  openSettings('harnesses');
}

/** Read once by the Harnesses page when it mounts, so a later visit doesn't reopen the same row. */
export function takeRequestedHarnessRow(): string | undefined {
  const key = requested;
  requested = undefined;
  return key;
}
