/**
 * Background harness CLI update checker: runs once shortly after startup and once per day,
 * pushing available CLI updates to the renderer so pickers can nudge one-click updates.
 * When `autoUpdateEnabled()` is true, strictly updates `app-runtime` binaries installed by
 * Vocs Code itself (never overwriting `system`, `bundled`, or `settings`-pinned binaries).
 */
import type { HarnessAvailability, HarnessId, HarnessUpdate } from '../shared/types';
import { HARNESS_UPDATE_PACKAGES, type InstallableHarness } from './runtime';
import { errorMessage } from './util/async';

export const HARNESS_UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const HARNESS_UPDATE_INITIAL_DELAY_MS = 30_000;

export function harnessesUsingPackage(pkg: InstallableHarness): HarnessId[] {
  return (Object.keys(HARNESS_UPDATE_PACKAGES) as HarnessId[]).filter((id) => HARNESS_UPDATE_PACKAGES[id] === pkg);
}

export function modelRefreshTargets(packages: readonly InstallableHarness[]): HarnessId[] {
  const affected = new Set<HarnessId>();
  for (const pkg of packages) {
    for (const id of harnessesUsingPackage(pkg)) affected.add(id);
    // Pi's catalog also depends on Codex, but Pi sessions don't block Codex updates.
    if (pkg === 'codex') affected.add('pi');
  }
  return [...affected];
}

export interface HarnessUpdateSchedulerDeps {
  checkUpdates: () => Promise<Partial<Record<HarnessId, HarnessUpdate>>>;
  availability: () => Promise<Partial<Record<HarnessId, HarnessAvailability>>>;
  install: (id: InstallableHarness) => Promise<{ ok: boolean; log: string }>;
  autoUpdateEnabled: () => boolean;
  /** Returns true when a live session is using `pkg` so unattended installs defer instead of racing a running binary. */
  hasActiveSession?: (pkg: InstallableHarness) => boolean;
  /** Runs after one or more managed binaries finish updating so open windows get fresh model catalogs. */
  onInstalled?: (packages: InstallableHarness[]) => Promise<void> | void;
  push: (updates: Partial<Record<HarnessId, HarnessUpdate>>) => void;
  log?: (level: 'debug' | 'info' | 'warn', message: string) => void;
  initialDelayMs?: number;
  intervalMs?: number;
}

export class HarnessUpdateScheduler {
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private inflight: Promise<void> | null = null;
  private stopped = false;

  constructor(private readonly deps: HarnessUpdateSchedulerDeps) {}

  start(): void {
    if (this.initialTimer || this.intervalTimer || this.stopped) return;
    const initialDelay = this.deps.initialDelayMs ?? HARNESS_UPDATE_INITIAL_DELAY_MS;
    const interval = this.deps.intervalMs ?? HARNESS_UPDATE_CHECK_INTERVAL_MS;
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      if (this.stopped) return;
      void this.runOnce();
      this.intervalTimer = setInterval(() => {
        if (!this.stopped) void this.runOnce();
      }, interval);
      this.intervalTimer.unref?.();
    }, initialDelay);
    this.initialTimer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  runOnce(): Promise<void> {
    if (this.inflight) return this.inflight;
    const task = (async () => {
      try {
        const updates = await this.deps.checkUpdates();
        if (this.stopped) return;
        this.deps.push(updates);
        if (!this.deps.autoUpdateEnabled()) return;

        const av = await this.deps.availability();
        if (this.stopped) return;

        // Deduplicate by npm package (e.g. codex and codex-exec share @openai/codex) and strictly
        // require `source === 'app-runtime'` so user-managed system binaries are never touched.
        const toInstall = new Set<InstallableHarness>();
        for (const [rawId, update] of Object.entries(updates) as [HarnessId, HarnessUpdate | undefined][]) {
          if (!update?.newer || !update.updatable) continue;
          if (av[rawId]?.source !== 'app-runtime') continue;
          const pkg = HARNESS_UPDATE_PACKAGES[rawId];
          if (pkg) toInstall.add(pkg);
        }
        if (!toInstall.size) return;

        const installed: InstallableHarness[] = [];
        for (const pkg of toInstall) {
          if (this.stopped) return;
          if (this.deps.hasActiveSession?.(pkg)) {
            this.deps.log?.('info', `deferring auto-update of ${pkg}: active session is using this runtime`);
            continue;
          }
          this.deps.log?.('info', `auto-updating managed harness CLI: ${pkg}`);
          try {
            const res = await this.deps.install(pkg);
            if (res.ok) installed.push(pkg);
            else this.deps.log?.('warn', `auto-update of ${pkg} failed`);
          } catch (e) {
            this.deps.log?.('warn', `auto-update of ${pkg} failed: ${errorMessage(e)}`);
          }
        }
        if (installed.length && !this.stopped) {
          const fresh = await this.deps.checkUpdates();
          if (!this.stopped) this.deps.push(fresh);
          if (!this.stopped && this.deps.onInstalled) {
            try {
              await this.deps.onInstalled(installed);
            } catch (e) {
              this.deps.log?.('debug', `post-auto-update model refresh failed: ${errorMessage(e)}`);
            }
          }
        }
      } catch (e) {
        this.deps.log?.('debug', `background harness update check skipped: ${errorMessage(e)}`);
      }
    })();
    this.inflight = task;
    return task.finally(() => {
      if (this.inflight === task) this.inflight = null;
    });
  }
}
