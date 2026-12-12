/** Daily background CLI update checks and opt-in auto-update strictly for app-runtime binaries. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HARNESS_UPDATE_CHECK_INTERVAL_MS,
  HarnessUpdateScheduler,
  harnessesUsingPackage,
  modelRefreshTargets
} from '../src/main/harness-update-scheduler';
import type { HarnessAvailability, HarnessId, HarnessUpdate } from '../src/shared/types';

describe('managed package targets', () => {
  it('blocks updates only for harnesses using the package', () => {
    expect(harnessesUsingPackage('claude')).toEqual(['claude']);
    expect(harnessesUsingPackage('codex')).toEqual(['codex', 'codex-exec']);
    expect(harnessesUsingPackage('pi')).toEqual(['pi']);
    expect(harnessesUsingPackage('dsh')).toEqual(['acp']);
  });

  it('refreshes Pi after Codex updates, only once when both packages update', () => {
    expect(modelRefreshTargets(['codex'])).toEqual(['codex', 'codex-exec', 'pi']);
    expect(modelRefreshTargets(['codex', 'pi'])).toEqual(['codex', 'codex-exec', 'pi']);
    expect(modelRefreshTargets(['pi', 'dsh', 'claude'])).toEqual(['pi', 'acp', 'claude']);
  });
});

describe('HarnessUpdateScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('checks once after the initial delay and then daily, pushing updates without auto-installing when disabled', async () => {
    const updates: Partial<Record<HarnessId, HarnessUpdate>> = {
      codex: { package: '@openai/codex', current: '0.169.1', latest: '0.177.3', newer: true, updatable: true }
    };
    const checkUpdates = vi.fn().mockResolvedValue(updates);
    const availability = vi.fn().mockResolvedValue({
      codex: { available: true, source: 'app-runtime' }
    } satisfies Partial<Record<HarnessId, HarnessAvailability>>);
    const install = vi.fn();
    const push = vi.fn();

    const scheduler = new HarnessUpdateScheduler({
      checkUpdates,
      availability,
      install,
      autoUpdateEnabled: () => false,
      push,
      initialDelayMs: 1_000,
      intervalMs: HARNESS_UPDATE_CHECK_INTERVAL_MS
    });
    scheduler.start();

    expect(checkUpdates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(checkUpdates).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith(updates);
    expect(install).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(HARNESS_UPDATE_CHECK_INTERVAL_MS);
    expect(checkUpdates).toHaveBeenCalledTimes(2);
    expect(install).not.toHaveBeenCalled();

    scheduler.stop();
    await vi.advanceTimersByTimeAsync(HARNESS_UPDATE_CHECK_INTERVAL_MS);
    expect(checkUpdates).toHaveBeenCalledTimes(2);
  });

  it('auto-updates only app-runtime binaries, deduplicating shared packages and never touching system or bundled binaries', async () => {
    const beforeUpdates: Partial<Record<HarnessId, HarnessUpdate>> = {
      codex: { package: '@openai/codex', current: '0.169.1', latest: '0.177.3', newer: true, updatable: true },
      'codex-exec': { package: '@openai/codex', current: '0.169.1', latest: '0.177.3', newer: true, updatable: true },
      pi: { package: '@earendil-works/pi-coding-agent', current: '1.7.0', latest: '1.10.0', newer: true, updatable: true },
      claude: { package: '@anthropic-ai/claude-code', current: '2.1.280', latest: '2.1.290', newer: true, updatable: false }
    };
    const afterUpdates: Partial<Record<HarnessId, HarnessUpdate>> = {
      codex: { package: '@openai/codex', current: '0.177.3', latest: '0.177.3', newer: false, updatable: true },
      'codex-exec': { package: '@openai/codex', current: '0.177.3', latest: '0.177.3', newer: false, updatable: true },
      pi: { package: '@earendil-works/pi-coding-agent', current: '1.7.0', latest: '1.10.0', newer: true, updatable: true },
      claude: beforeUpdates.claude
    };
    const checkUpdates = vi.fn().mockResolvedValueOnce(beforeUpdates).mockResolvedValueOnce(afterUpdates);
    const availability = vi.fn().mockResolvedValue({
      codex: { available: true, source: 'app-runtime' },
      'codex-exec': { available: true, source: 'app-runtime' },
      // System PATH binary must NOT be auto-updated.
      pi: { available: true, source: 'system' },
      claude: { available: true, source: 'bundled' }
    } satisfies Partial<Record<HarnessId, HarnessAvailability>>);
    const install = vi.fn().mockResolvedValue({ ok: true, log: 'installed' });
    const push = vi.fn();

    const scheduler = new HarnessUpdateScheduler({
      checkUpdates,
      availability,
      install,
      autoUpdateEnabled: () => true,
      push
    });

    await scheduler.runOnce();
    // Only codex (once, not twice for codex + codex-exec) was auto-installed.
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith('codex');
    // Re-checked and pushed fresh state after install.
    expect(checkUpdates).toHaveBeenCalledTimes(2);
    expect(push).toHaveBeenLastCalledWith(afterUpdates);
  });

  it('defers auto-update for harnesses with active sessions and notifies onInstalled for updated packages', async () => {
    const updates: Partial<Record<HarnessId, HarnessUpdate>> = {
      codex: { package: '@openai/codex', current: '0.169.1', latest: '0.177.3', newer: true, updatable: true },
      pi: { package: '@earendil-works/pi-coding-agent', current: '1.7.0', latest: '1.10.0', newer: true, updatable: true }
    };
    const availability: Partial<Record<HarnessId, HarnessAvailability>> = {
      codex: { available: true, source: 'app-runtime' },
      pi: { available: true, source: 'app-runtime' }
    };
    const install = vi.fn().mockResolvedValue({ ok: true, log: 'ok' });
    const onInstalled = vi.fn();
    const log = vi.fn();
    const scheduler = new HarnessUpdateScheduler({
      checkUpdates: vi.fn().mockResolvedValue(updates),
      availability: vi.fn().mockResolvedValue(availability),
      install,
      autoUpdateEnabled: () => true,
      hasActiveSession: (pkg) => pkg === 'codex',
      onInstalled,
      push: vi.fn(),
      log
    });

    await scheduler.runOnce();
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith('pi');
    expect(onInstalled).toHaveBeenCalledWith(['pi']);
    expect(log).toHaveBeenCalledWith('info', expect.stringContaining('deferring auto-update of codex'));
  });
});
