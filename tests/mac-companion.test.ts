import { describe, expect, it, vi } from 'vitest';
import { launchMacCompanion } from '../src/main/mac-companion';
import { LAUNCH_MAC_COMPANION } from '../src/shared/mac-companion';

describe('Mac control companion', () => {
  it('only opens the fixed Freefall bundle, passing no prompt or shell command', async () => {
    const launch = vi.fn((_file: string, _args: string[], callback: (error: Error | null) => void) => callback(null));
    await expect(launchMacCompanion('darwin', launch)).resolves.toEqual({ ok: true });
    expect(launch).toHaveBeenCalledExactlyOnceWith('/usr/bin/open', ['-b', 'ai.freefall.app'], expect.any(Function));
  });
  it('does not launch on other platforms and reports a missing app', async () => {
    const launch = vi.fn((_file: string, _args: string[], callback: (error: Error | null) => void) => callback(new Error('missing')));
    await expect(launchMacCompanion('linux', launch)).resolves.toMatchObject({ ok: false });
    expect(launch).not.toHaveBeenCalled();
    await expect(launchMacCompanion('darwin', launch)).resolves.toMatchObject({ ok: false, error: expect.stringContaining('Freefall') });
    expect(LAUNCH_MAC_COMPANION).not.toMatch(/^app:/);
  });
});
