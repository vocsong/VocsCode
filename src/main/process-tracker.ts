/**
 * Tracks every OS process Vocs Code started, however it was started: the process tree under the
 * main process, sampled in the background, with each process attributed to the session (or
 * terminal, or app service) it works for. Electron-free so it is unit-tested in Node.
 *
 * - Attribution: a ChildProcess started inside a session's owner context is claimed for that
 *   session (process-context.ts); a terminal's root comes from the terminal manager; everything
 *   below a claimed process inherits its owner.
 * - Orphans: Windows never re-parents, so a process whose Vocs Code parent exited keeps pointing at
 *   a dead PID. A process tracked in the previous sample that the walk no longer reaches, or a new
 *   child of a tracked process that has just died, is kept as orphaned with its whole subtree.
 * - Detached launches: a session's processes are put into that session's Windows Job Object (as
 *   soon as a harness CLI is spawned, and on every sample for anything found later). A process they
 *   start stays in the Job, so one launched through a shell that exits at once (`Start-Process`
 *   from a tool call) is still the session's, though no sample ever saw its parent.
 * - Earlier runs: the tracked set is saved to disk, so a process still alive from a run that quit
 *   or crashed is found again on the next launch.
 *
 * A PID alone is never trusted: every comparison also matches the creation time.
 */
import { byCodeUnit } from '../shared/compare';
import type { ProcessEndResult, ProcessList, ProcessOwner, ProcessSummary, ProcessTarget, SessionOngoingProcess, TrackedProcess } from '../shared/processes';
import { classifySessionOngoingProcesses, canSeeInto, CONSOLE_HOSTS, describeAmong, describeProcess, isMcpInfrastructure, processKey, sessionCommands, splitCommandLine } from '../shared/processes';
import { readJson, writeJson } from './util/fs';
import { JOB_OWNER, type AdoptTarget, type ProcessSource, type RawProcess } from './process-snapshot';
import { observeOwnedSpawns } from './process-context';

export interface TerminalRoot {
  pid?: number;
  sessionId: string;
  terminalId: string;
  title?: string;
}

export interface ProcessTrackerOptions {
  source: ProcessSource;
  /** The app's main process: the root every tracked process descends from. */
  rootPid: number;
  /** Chromium's own processes (renderer, GPU, utility): part of the app, never listed or ended. */
  internalPids?: () => number[];
  /** Terminal tabs' roots, which the PTY layer starts outside child_process. */
  terminalRoots?: () => TerminalRoot[];
  /** Where the tracked set is saved for the next run. */
  registryFile?: string;
  cpuCount?: number;
  /** Background sampling interval; the panel's own polling samples faster while it is open. */
  intervalMs?: number;
  now?: () => number;
  onSummary?: (summary: ProcessSummary) => void;
  /** Successful full OS sample, including processes outside the app's tracked tree. */
  onSnapshot?: (processes: readonly RawProcess[]) => void;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /** Injected for tests; process.kill otherwise. */
  signal?: (pid: number, signal: NodeJS.Signals | 0) => void;
  platform?: NodeJS.Platform;
  /** Whether to observe ChildProcess spawns (tests drive `claim` directly). */
  observeSpawns?: boolean;
  /**
   * Whether the host currently has any active work (running sessions, open terminals, panel
   * subscribers) that warrants periodic OS polling. When absent or returning false and no processes
   * or claims remain, periodic polling pauses until woken by `claim`, `soon`, `list` or `wake`.
   */
  hasWork?: () => boolean;
}

interface Claim {
  owner: ProcessOwner;
  at: number;
  /** Which one it was since the app began, because two can come in one millisecond. */
  nth: number;
  startedAt?: number;
}

interface Stopped { at: number; nth: number }

interface SavedProcess {
  pid: number;
  ppid: number;
  startedAt: number;
  name: string;
  command?: string;
  owner: ProcessOwner;
  unproven?: boolean;
}

interface Registry {
  version: 1;
  savedAt: number;
  /** It says which processes are `unproven`. Versions that don't know that leave it out, and nothing they saved is proven. */
  marks?: 1;
  processes: SavedProcess[];
}

/** Core Windows processes are not app work, even if their creation time is readable. */
const WINDOWS_SYSTEM_IMAGES = new Set([
  'system', 'secure system', 'registry', 'memory compression',
  'smss.exe', 'csrss.exe', 'wininit.exe', 'winlogon.exe', 'services.exe', 'lsass.exe', 'lsm.exe'
]);
/** A list answered this recently is current enough for a polling panel. */
const FRESH_MS = 1_500;
/** An unbound claim whose process never showed up is dropped after this. */
const CLAIM_TTL_MS = 60_000;
/** Slack between the clock that stamps creation times and the one that stamps samples. */
const CLOCK_SLACK_MS = 1_000;
/** Windows stamps milliseconds. One created later than this after the app heard of its start only has the same PID. */
const SPAWN_SLACK_MS = 50;
const POSIX_GRACE_MS = 1_500;
/** What a stopped session left is ended this often, since some of it starts something while it is being ended. */
const END_ROUNDS = 3;
/** Windows takes a moment to take down a process that was ended. */
const END_SETTLE_MS = 300;
/** Stopping a session waits this long for a look at what runs before it, and after it. */
const LOOK_BEFORE_MS = 500;
const LOOK_AFTER_MS = 10_000;
/** Processor time that counts as having done something. An idle process gathers a few milliseconds now and then. */
const SIGN_CPU_MS = 100;
/** An older sample says nothing about now. */
const SIGN_FRESH_MS = 60_000;

interface Sample { list: ProcessList; tracked: Map<string, TrackedProcess>; raw: RawProcess[] }

export interface SignOfLife { at: number; clear: boolean }

export class ProcessTracker {
  private readonly claims = new Map<number, Claim>();
  /** The previous sample's tracked set (with console hosts), keyed by pid:startedAt. */
  private known = new Map<string, TrackedProcess>();
  private knownAt = 0;
  private readonly cpu = new Map<string, { cpuMs: number; at: number }>();
  private readonly commands = new Map<string, string>();
  /** What each session's commands were at their last sign of life. */
  private readonly signs = new Map<string, { keys: string; cpuMs: number; at: number; clear: boolean }>();
  private bySession: Record<string, SessionOngoingProcess[]> = {};
  /** Sessions the user had a terminal tab in. What only their Job knows may come from there. */
  private readonly withTerminals = new Set<string>();
  /** Sessions that opened a program with a window. What only their Job knows may have been started from there. */
  private readonly withWindows = new Set<string>();
  /** What this sample knows from its session's Job alone. */
  private jobOnly = new Set<string>();
  /** What this sample could not read well enough to tell whether it has a window. */
  private unread = new Set<string>();
  /** What runs on after its session was stopped, because it would not end or can't be proven to be the session's. */
  private readonly unended = new Map<string, Set<string>>();
  /** Processes known before whose creation time can't be read any more, with their session, for as long as that PID is there. */
  private readonly faded = new Map<number, TrackedProcess>();
  /** How many claims there were. */
  private claimed = 0;
  /** The last claim for each session. It stands once that process is gone again. */
  private readonly startedFor = new Map<string, number>();
  /** Sessions with something that could not be made out in this sample. True: no Job could be read. */
  private incomplete: true | Set<string> = new Set();
  private latest: Sample | null = null;
  private inflight: Promise<ProcessList> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private soonTimer: ReturnType<typeof setTimeout> | null = null;
  private stopObserving: (() => void) | null = null;
  /** Undefined until the live list is saved, even if it is empty and replaces an old registry. */
  private savedSignature?: string;
  private saving: Promise<void> = Promise.resolve();
  /** Serialized last summary pushed to `onSummary`, so unchanged idle badges are not re-broadcast. */
  private lastSummarySignature?: string;
  /** True after `start()` has been called and before `close()`. */
  private started = false;
  /** Processes the reader refused to put into a Job (another user's, elevated); not retried. */
  private readonly unadoptable = new Set<string>();
  private loaded: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly opts: ProcessTrackerOptions) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private hasPotentialWork(): boolean {
    if (this.known.size > 0 || this.claims.size > 0) return true;
    if ((this.opts.terminalRoots?.().length ?? 0) > 0) return true;
    return this.opts.hasWork?.() ?? false;
  }

  private ensurePolling(): void {
    if (this.closed || !this.started || this.timer) return;
    this.timer = setInterval(() => void this.refresh().catch(() => undefined), this.opts.intervalMs ?? 10_000);
    this.timer.unref?.();
  }

  private pausePolling(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  start(): void {
    if (this.closed || this.started) return;
    this.started = true;
    if (this.opts.observeSpawns !== false) this.stopObserving = observeOwnedSpawns((pid, owner) => this.claim(pid, owner));
    void this.load();
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (!this.closed) void this.refresh().catch(() => undefined);
    }, 2_000);
    this.startupTimer.unref?.();
  }

  /** Re-arms periodic sampling when a session starts or a panel subscriber attaches. */
  wake(): void {
    if (this.closed || !this.started) return;
    this.ensurePolling();
  }

  /** Re-emits the last known summary after a renderer reload without forcing an OS snapshot. */
  republishSummary(): void {
    if (!this.latest) return;
    const processes = this.latest.list.processes;
    const bySession = classifySessionOngoingProcesses(processes);
    const hasBySession = Object.keys(bySession).length > 0;
    this.opts.onSummary?.({
      count: processes.length,
      orphaned: processes.filter((p) => p.orphaned).length,
      ...(hasBySession ? { bySession } : {})
    });
  }

  /** Attributes a process the app just started; bound to its creation time on the next sample. */
  claim(pid: number, owner: ProcessOwner): void {
    if (pid <= 0) return;
    this.claims.set(pid, { owner, at: this.now(), nth: ++this.claimed });
    if (owner.sessionId) this.startedFor.set(owner.sessionId, this.claimed);
    this.ensurePolling();
    // Into the session's Job straight away, before the harness has started anything of its own.
    const job = this.jobKey(owner);
    if (job) void this.adopt(job, [{ pid, startedAt: 0, latest: this.now() + SPAWN_SLACK_MS, parent: this.opts.rootPid }]);
  }

  /** The Job a process working for `owner` joins, or null when it joins none. */
  private jobKey(owner: ProcessOwner): string | null {
    if (!this.opts.source.adopt || !owner.sessionId || !JOB_OWNER.test(owner.sessionId)) return null;
    return owner.sessionId;
  }

  private async adopt(job: string, targets: AdoptTarget[]): Promise<void> {
    try {
      const results = await this.opts.source.adopt!(job, targets);
      for (const target of targets) {
        const result = results.get(target.pid);
        if (result === undefined || result === true) continue;
        if (target.startedAt) this.unadoptable.add(processKey(target));
        this.opts.log?.('debug', `processes: ${target.pid} stays out of ${job}'s job (${result})`);
      }
    } catch (e) {
      this.opts.log?.('debug', `processes: could not adopt into ${job}'s job (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  /** The last successful sample as it is, without taking a new one. */
  lastList(): ProcessList | undefined {
    return this.latest?.list;
  }

  /** The latest list, sampling again unless the last sample is still fresh. */
  async list(): Promise<ProcessList> {
    if (this.latest && this.now() - this.latest.list.sampledAt < FRESH_MS) return this.latest.list;
    return this.refresh();
  }

  /**
   * Samples shortly, coalescing bursts: a new terminal's shell is not a ChildProcess, so it joins
   * its session's Job only when a sample finds it, and that should happen before anything is typed.
   */
  soon(delayMs = 500): void {
    if (this.closed) return;
    this.ensurePolling();
    if (this.soonTimer) return;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      void this.refresh().catch(() => undefined);
    }, delayMs);
    this.soonTimer.unref?.();
  }

  refresh(): Promise<ProcessList> {
    if (this.inflight) return this.inflight;
    this.inflight = this.sample().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  /**
   * Ends each target and everything under it, parents first so nothing respawns a child already
   * ended. Only processes in a fresh sample's tracked set can be named; the app itself never is.
   * `only`: what of that sample may be ended. Nothing else is, not even below a target.
   */
  async end(targets: ProcessTarget[], only?: (latest: Sample) => ReadonlySet<string>): Promise<ProcessEndResult> {
    const fresh = await this.refresh();
    const latest = this.latest;
    const failed: ProcessEndResult['failed'] = [];
    // Never act on an older sample: by now its PIDs may name other processes.
    if (fresh.error || !latest || latest.list !== fresh) return { ended: 0, failed: targets.map((t) => ({ pid: t.pid, error: fresh.error ?? 'Processes could not be read.' })) };
    const allowed = only?.(latest);
    const children = childMap(latest.raw);
    const victims: RawProcess[] = [];
    const seen = new Set<string>();
    for (const target of targets) {
      const tracked = latest.tracked.get(processKey(target));
      if (!tracked) {
        failed.push({ pid: target.pid, error: 'Not a running Vocs Code process.' });
        continue;
      }
      const queue = [latest.raw.find((p) => p.pid === tracked.pid && p.startedAt === tracked.startedAt)!];
      while (queue.length) {
        const p = queue.shift()!;
        const key = processKey(p);
        if (seen.has(key) || !latest.tracked.has(key) || allowed && !allowed.has(key)) continue;
        seen.add(key);
        victims.push(p);
        for (const child of children.get(p.pid) ?? []) if (startedUnder(child, p)) queue.push(child);
      }
    }
    const mayEnd = (p: RawProcess, latestNow: Sample) => latestNow.tracked.has(processKey(p)) && (!only || only(latestNow).has(processKey(p)));
    const signal = this.opts.signal ?? ((pid: number, sig: NodeJS.Signals | 0) => void process.kill(pid, sig));
    const windows = (this.opts.platform ?? process.platform) === 'win32';
    let ended = 0;
    for (const v of victims) {
      try {
        // On Windows every signal is TerminateProcess; POSIX gets a chance to exit cleanly first.
        signal(v.pid, windows ? 'SIGKILL' : 'SIGTERM');
        ended++;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') ended++;
        else failed.push({ pid: v.pid, error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (!windows && victims.length) {
      await new Promise((r) => setTimeout(r, POSIX_GRACE_MS));
      // One that is gone has left its PID to anybody, and one that asks what to save has a window now.
      const after = await this.refresh();
      const now = after.error ? null : this.latest;
      for (const v of victims) {
        if (!now || !mayEnd(v, now)) continue;
        try {
          signal(v.pid, 0);
          signal(v.pid, 'SIGKILL');
        } catch {
          /* exited */
        }
      }
    }
    this.opts.log?.('info', `processes: ended ${ended} process(es)${failed.length ? `, ${failed.length} failed` : ''}`);
    if (this.latest) this.latest = { ...this.latest, list: { ...this.latest.list, sampledAt: 0 } };
    return { ended, failed };
  }

  /**
   * Stops these sessions and ends what they started and left running. Never what runs in a terminal tab, what the
   * session starts if it goes on meanwhile, what can hold a window of the user's, or what is only inferred to be theirs. `leftRunning` names what stays.
   * False: what runs could not be read, so nothing more was ended, or not before its harness was gone, so some of it may be missed.
   * `mayEnd` is asked once they are stopped. If it says no or throws, nothing is ended.
   */
  async endStarted(sessionIds: readonly string[], stop: (sessionId: string) => Promise<void>, mayEnd?: () => Promise<boolean>): Promise<boolean> {
    // Without a Job, only what was seen under the harness is known to be the session's once the harness is gone.
    const before = await this.look(LOOK_BEFORE_MS);
    const stopped = new Map<string, Stopped>();
    for (const id of sessionIds) {
      // Someone can write to it as soon as its harness is told to go, and what starts then is not to be ended.
      stopped.set(id, { at: this.now(), nth: this.claimed });
      await stop(id);
    }
    if (mayEnd && !await mayEnd()) return true;
    for (const id of sessionIds) this.unended.delete(id);
    for (let round = 0; ; round++) {
      const latest = await this.look(LOOK_AFTER_MS);
      if (!latest) return false;
      const missed = [...stopped.keys()].some((id) => this.incomplete === true || this.incomplete.has(id));
      const { own, spared } = this.startedBy(stopped, latest);
      if ((own.length || missed) && round < END_ROUNDS) {
        if (own.length) await this.end(own, (now) => new Set(this.startedBy(stopped, now).own.map(processKey)));
        await new Promise((resolve) => setTimeout(resolve, END_SETTLE_MS));
        continue;
      }
      for (const p of [...own, ...spared]) {
        const id = p.owner.sessionId;
        if (!id) continue;
        this.unended.set(id, (this.unended.get(id) ?? new Set()).add(processKey(p)));
      }
      if (own.length) this.opts.log?.('warn', `processes: ${own.length} process(es) of a stopped session would not end`);
      return !!before && !missed;
    }
  }

  /** A sample begun after this call. Null if it failed or took too long. */
  private async look(withinMs: number): Promise<Sample | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), withinMs); });
    const sampled = (async () => {
      await Promise.allSettled([this.inflight]);
      return this.refresh();
    })().catch((e: unknown) => {
      this.opts.log?.('warn', `processes: could not look at what a session left (${e instanceof Error ? e.message : String(e)})`);
      return null;
    });
    const list = await Promise.race([sampled, late]);
    clearTimeout(timer);
    return list && !list.error ? this.latest : null;
  }

  /** What these sessions started before they were stopped. */
  private startedBy(stopped: ReadonlyMap<string, Stopped>, { tracked, raw }: Sample): { own: TrackedProcess[]; spared: TrackedProcess[] } {
    const own: TrackedProcess[] = [];
    const spared: TrackedProcess[] = [];
    // `ps` rounds down to the second, and may be off by one.
    const slack = (this.opts.platform ?? process.platform) === 'win32' ? 0 : 2 * CLOCK_SLACK_MS;
    const byPid = new Map(raw.map((p) => [p.pid, p]));
    const claimedSince = (p: TrackedProcess, { nth }: Stopped): boolean => {
      for (let next: Pick<RawProcess, 'pid' | 'ppid' | 'startedAt'> | undefined = p, hops = 0; next && hops < 64; hops++) {
        const claim = this.claims.get(next.pid);
        if (claim && claim.startedAt === next.startedAt && claim.nth > nth) return true;
        const parent = byPid.get(next.ppid);
        next = parent && startedUnder(next, parent) ? parent : undefined;
      }
      return false;
    };
    for (const p of tracked.values()) {
      const stop = stopped.get(p.owner.sessionId ?? '');
      if (!stop || p.owner.terminalId || CONSOLE_HOSTS.has(p.name.toLowerCase())) continue;
      // Someone wrote to it again. What only may be the new harness's is left as well, but named.
      if (claimedSince(p, stop)) continue;
      ((this.startedFor.get(p.owner.sessionId ?? '') ?? 0) > stop.nth && p.startedAt >= stop.at - slack || p.unproven || p.windowed || this.unread.has(processKey(p)) ? spared : own).push(p);
    }
    return { own: own.sort((a, b) => a.startedAt - b.startedAt || a.pid - b.pid), spared };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    if (this.startupTimer) clearTimeout(this.startupTimer);
    this.startupTimer = null;
    // One last sample saves what is alive now, so the next launch can find what outlives this run.
    // Skipped when nothing was ever sampled: starting the Windows reader during quit would only delay it.
    if (this.latest) {
      try {
        await this.refresh();
      } catch {
        /* best effort */
      }
    }
    this.closed = true;
    this.stopObserving?.();
    this.stopObserving = null;
    if (this.timer) clearInterval(this.timer);
    if (this.soonTimer) clearTimeout(this.soonTimer);
    this.soonTimer = null;
    this.timer = null;
    this.opts.source.close();
    // What the next run may end depends on it.
    await this.saving;
  }

  private load(): Promise<void> {
    if (!this.loaded) {
      this.loaded = (async () => {
        if (!this.opts.registryFile) return;
        // A corrupt file is quarantined and reported by readJson; tracking starts from the live tree.
        const saved = await readJson<Registry | null>(this.opts.registryFile, null, { log: this.opts.log });
        if (!saved || saved.version !== 1 || !Array.isArray(saved.processes)) return;
        const marked = saved.marks === 1;
        for (const p of saved.processes) {
          if (!p || typeof p.pid !== 'number' || typeof p.startedAt !== 'number' || !p.startedAt) continue;
          const record: TrackedProcess = { pid: p.pid, ppid: p.ppid, startedAt: p.startedAt, name: p.name, command: p.command, owner: p.owner ?? {}, orphaned: true, previousRun: true, ...(p.unproven || !marked ? { unproven: true } : {}) };
          this.known.set(processKey(record), record);
        }
      })().catch((e) => this.opts.log?.('warn', `processes: could not read the saved process list (${e instanceof Error ? e.message : String(e)})`));
    }
    return this.loaded;
  }

  private async sample(): Promise<ProcessList> {
    await this.load();
    const at = this.now();
    let raw: RawProcess[];
    try {
      raw = await this.opts.source.snapshot();
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e), sampledAt: at, processes: [] };
    }
    this.opts.onSnapshot?.(raw);
    const faded = new Set(raw.flatMap((p) => hasCreationTime(p) ? [] : [p.pid]));
    for (const p of this.known.values()) if (p.owner.sessionId && !p.owner.terminalId && faded.has(p.pid)) this.faded.set(p.pid, p);
    for (const pid of this.faded.keys()) if (!faded.has(pid)) this.faded.delete(pid);
    let members = new Map<string, number[]>();
    this.incomplete = new Set();
    try {
      members = await this.opts.source.jobs?.() ?? members;
      // One that is not in the table at all has started since.
      const readable = new Set(raw.flatMap((p) => hasCreationTime(p) ? [p.pid] : []));
      this.incomplete = new Set([...[...members].flatMap(([owner, pids]) => pids.every((pid) => readable.has(pid)) ? [] : [owner]), ...[...this.faded.values()].flatMap((p) => p.owner.sessionId ?? [])]);
    } catch (e) {
      this.incomplete = true;
      this.opts.log?.('debug', `processes: jobs unavailable (${e instanceof Error ? e.message : String(e)})`);
    }
    const tracked = this.classify(raw, at, members);
    await this.adoptNew(tracked, members);
    await this.fillCommands(tracked);
    await this.markWindows(tracked, raw);
    // Chromium helpers that getAppMetrics did not name (crashpad) carry the app's own image and a --type switch.
    const root = raw.find((p) => p.pid === this.opts.rootPid);
    for (const [key, p] of tracked) {
      if (root && p.ppid === root.pid && p.name === root.name && / --type=/.test(p.command ?? '')) tracked.delete(key);
    }
    const byKey = new Map(raw.map((p) => [processKey(p), p]));
    for (const [key, p] of tracked) {
      const cpuMs = byKey.get(key)?.cpuMs ?? 0;
      const prev = this.cpu.get(key);
      if (prev && at > prev.at) p.cpu = Math.max(0, Math.min(100, ((cpuMs - prev.cpuMs) / (at - prev.at) / (this.opts.cpuCount || 1)) * 100));
      this.cpu.set(key, { cpuMs, at });
    }
    for (const key of [...this.cpu.keys()]) if (!tracked.has(key)) this.cpu.delete(key);
    for (const key of [...this.commands.keys()]) if (!tracked.has(key)) this.commands.delete(key);

    this.noteSigns([...tracked.values()], (key) => byKey.get(key)?.cpuMs ?? 0, at);

    this.known = new Map([...[...this.faded.values()].map((p) => [processKey(p), p] as const), ...tracked]);
    this.knownAt = at;
    this.pruneClaims(raw, at);
    for (const [id, keys] of this.unended) if (![...keys].some((key) => tracked.has(key))) this.unended.delete(id);
    const processes = [...tracked.values()].filter((p) => !CONSOLE_HOSTS.has(p.name.toLowerCase())).sort((a, b) => a.startedAt - b.startedAt || a.pid - b.pid);
    const list: ProcessList = { sampledAt: at, processes };
    this.latest = { list, tracked, raw };
    this.save(processes);
    const bySession = classifySessionOngoingProcesses(processes);
    this.bySession = bySession;
    const hasBySession = Object.keys(bySession).length > 0;
    const summary: ProcessSummary = {
      count: processes.length,
      orphaned: processes.filter((p) => p.orphaned).length,
      ...(hasBySession ? { bySession } : {})
    };
    const summarySignature = JSON.stringify(summary);
    if (summarySignature !== this.lastSummarySignature) {
      this.lastSummarySignature = summarySignature;
      this.opts.onSummary?.(summary);
    }
    // Pause background OS polling once nothing is tracked, claimed, or active in the host.
    if (this.hasPotentialWork()) this.ensurePolling();
    else this.pausePolling();
    return list;
  }

  /** A command shows life by using the processor, and by starting or ending something. */
  private noteSigns(tracked: readonly TrackedProcess[], cpuOf: (key: string) => number, at: number): void {
    const commands = sessionCommands(tracked);
    const live = new Set(tracked.flatMap((p) => p.owner.sessionId ?? []));
    for (const id of this.signs.keys()) if (!live.has(id) && !commands.has(id)) this.signs.delete(id);
    for (const id of new Set([...commands.keys(), ...this.signs.keys()])) {
      const clear = canSeeInto(commands.get(id) ?? []);
      const own = (commands.get(id) ?? []).map(processKey).sort(byCodeUnit);
      const [keys, cpuMs, before] = [own.join(), own.reduce((sum, key) => sum + cpuOf(key), 0), this.signs.get(id)];
      if (!before || before.keys !== keys || cpuMs - before.cpuMs >= SIGN_CPU_MS) this.signs.set(id, { keys, cpuMs, at, clear });
      else before.clear = clear;
    }
  }

  /** When a session's own commands last did something, 0 if they never did. `clear`: they can be seen, so otherwise they are quiet. Undefined if nothing can be told right now. */
  lastSign(sessionId: string): SignOfLife | undefined {
    if (!this.latest) return undefined;
    // Nothing is sampled while the app has nothing running at all, and then there is nothing to miss.
    if (this.timer && this.now() - this.latest.list.sampledAt > SIGN_FRESH_MS) return undefined;
    const sign = this.signs.get(sessionId);
    return { at: sign?.at ?? 0, clear: sign?.clear ?? true };
  }

  /** What a session left running that its harness may not know of, such as a server that detached itself. Only a sample from after `since` can tell. */
  leftRunning(sessionId: string, since: number): string[] {
    if (!this.latest) return [];
    // What was left when it was stopped is named whatever it is, each with what is under it as one.
    const { tracked } = this.latest;
    const unended = [...this.unended.get(sessionId) ?? []].flatMap((key) => tracked.get(key) ?? []);
    const roots = unended.filter((p) => !unended.some((parent) => parent !== p && parent.pid === p.ppid && parent.startedAt <= p.startedAt));
    const named = new Set(unended.map(processKey));
    const rest = this.latest.list.sampledAt <= since ? [] : (this.bySession[sessionId] ?? []).filter((entry) => !entry.terminalId && !named.has(processKey(entry)));
    return [...roots.map((p) => describeAmong(p, unended)), ...rest.map((entry) => entry.label)];
  }

  /** The terminal tabs of a session in which something runs, by title. */
  openTabs(sessionId: string): string[] {
    const tabs = new Map<string, string>();
    for (const p of [...this.latest?.tracked.values() ?? []].sort((a, b) => a.startedAt - b.startedAt)) {
      const { terminalId, label } = p.owner;
      if (p.owner.sessionId !== sessionId || !terminalId || CONSOLE_HOSTS.has(p.name.toLowerCase())) continue;
      if (label || !tabs.has(terminalId)) tabs.set(terminalId, label ?? describeProcess(p));
    }
    return [...tabs.values()];
  }

  /** Puts every session process not yet in its session's Job into it, so its future children are too. */
  private async adoptNew(tracked: Map<string, TrackedProcess>, members: Map<string, number[]>): Promise<void> {
    const pending = new Map<string, { pid: number; startedAt: number }[]>();
    for (const [key, p] of tracked) {
      const job = this.jobKey(p.owner);
      // What an earlier run left is not this run's session work: it stays left behind.
      if (!job || p.previousRun || this.unadoptable.has(key) || CONSOLE_HOSTS.has(p.name.toLowerCase())) continue;
      if (members.get(job)?.includes(p.pid)) continue;
      if (!pending.has(job)) pending.set(job, []);
      pending.get(job)!.push({ pid: p.pid, startedAt: p.startedAt });
    }
    for (const [job, targets] of pending) await this.adopt(job, targets);
    for (const key of [...this.unadoptable]) if (!tracked.has(key)) this.unadoptable.delete(key);
  }

  /**
   * The tracked set for one sample: the walk from the app, then whatever a session's Job holds that
   * the walk missed, then orphans and their subtrees.
   */
  private classify(raw: RawProcess[], at: number, members: Map<string, number[]> = new Map()): Map<string, TrackedProcess> {
    const byKey = new Map(raw.map((p) => [processKey(p), p]));
    const children = childMap(raw);
    const windows = (this.opts.platform ?? process.platform) === 'win32';
    const internal = new Set([this.opts.rootPid, ...(this.opts.internalPids?.() ?? [])]);
    if (this.opts.source.helperPid) internal.add(this.opts.source.helperPid);
    const terminals = new Map<number, ProcessOwner>();
    for (const t of this.opts.terminalRoots?.() ?? []) {
      if (!t.pid) continue;
      this.withTerminals.add(t.sessionId);
      terminals.set(t.pid, { sessionId: t.sessionId, terminalId: t.terminalId, label: t.title });
    }
    const tracked = new Map<string, TrackedProcess>();
    this.jobOnly = new Set();
    const visited = new Set<string>();

    const ownerOf = (p: RawProcess, inherited: ProcessOwner): ProcessOwner => {
      const claim = this.claims.get(p.pid);
      // What the app starts is its own child. Another process with that PID is not.
      if (claim && (claim.startedAt === undefined ? p.ppid === this.opts.rootPid && p.startedAt <= claim.at + (windows ? SPAWN_SLACK_MS : CLOCK_SLACK_MS) : claim.startedAt === p.startedAt)) {
        claim.startedAt = p.startedAt;
        return claim.owner;
      }
      return terminals.get(p.pid) ?? inherited;
    };
    const walk = (start: RawProcess, owner: ProcessOwner, flags: { orphaned?: boolean; previousRun?: boolean; unproven?: boolean; jobOnly?: boolean }, includeStart: boolean) => {
      const queue: [RawProcess, ProcessOwner][] = [[start, owner]];
      while (queue.length) {
        const [p, inherited] = queue.shift()!;
        // All attribution paths converge here. Unreadable rows cannot own a subtree, enter
        // a session's Job through sampling, or enter the tracked set used for ending processes.
        if (!hasCreationTime(p) || (windows && WINDOWS_SYSTEM_IMAGES.has(p.name.toLowerCase()))) continue;
        const key = processKey(p);
        if (visited.has(key)) continue;
        visited.add(key);
        let own = inherited;
        if (p !== start || includeStart) {
          if (!internal.has(p.pid)) {
            own = ownerOf(p, inherited);
            if (flags.jobOnly && !this.known.has(key)) this.jobOnly.add(key);
            tracked.set(key, { pid: p.pid, ppid: p.ppid, startedAt: p.startedAt, name: p.name, command: p.command ?? this.commands.get(key), memory: p.memory, owner: own, ...(flags.orphaned ? { orphaned: true } : {}), ...(flags.previousRun ? { previousRun: true } : {}), ...(flags.unproven ? { unproven: true } : {}) });
          }
        }
        const forChildren = childOwner(own, p.name);
        for (const child of children.get(p.pid) ?? []) if (startedUnder(child, p)) queue.push([child, forChildren]);
      }
    };

    const root = raw.find((p) => p.pid === this.opts.rootPid);
    if (root) walk(root, {}, {}, false);
    // A terminal's shell is the app's whatever the pseudo-console made its parent; the terminal
    // manager holds it open right now, so its PID cannot have been reused.
    for (const [pid, owner] of terminals) {
      const live = raw.find((p) => p.pid === pid);
      if (live && !visited.has(processKey(live)) && !internal.has(pid)) walk(live, owner, {}, true);
    }

    // In a session's Job but no longer under the app: started through a launcher that has exited.
    // A Job lists only live members, so a listed PID names that member, not a reused PID.
    const livePids = new Map(raw.map((p) => [p.pid, p]));
    for (const [owner, pids] of members) {
      for (const pid of pids) {
        const live = livePids.get(pid);
        if (!live || visited.has(processKey(live)) || internal.has(pid)) continue;
        const prev = this.known.get(processKey(live));
        walk(live, prev?.owner ?? { sessionId: owner }, { orphaned: true, previousRun: prev?.previousRun, unproven: prev ? prev.unproven : this.withTerminals.has(owner) || this.claims.has(pid) && live.ppid !== this.opts.rootPid, jobOnly: !prev }, true);
      }
    }
    // Tracked last time and still alive, but no longer under the app: its parent chain broke.
    for (const [key, prev] of this.known) {
      const live = byKey.get(key);
      if (!live || visited.has(key) || internal.has(live.pid)) continue;
      walk(live, prev.owner, { orphaned: true, previousRun: prev.previousRun, unproven: prev.unproven }, true);
    }
    // Started since the last sample by a tracked process that has died since: still the app's.
    // An occupied PID with an unreadable creation time is not evidence that its parent died.
    const dead = new Map<number, TrackedProcess>();
    for (const prev of this.known.values()) if (!livePids.has(prev.pid) && !prev.previousRun) dead.set(prev.pid, prev);
    if (dead.size) {
      for (const p of raw) {
        const parent = dead.get(p.ppid);
        const key = processKey(p);
        if (!parent || visited.has(key) || internal.has(p.pid) || !hasCreationTime(p)) continue;
        if (p.startedAt < parent.startedAt || p.startedAt < this.knownAt - CLOCK_SLACK_MS || p.startedAt > at + CLOCK_SLACK_MS) continue;
        // The PID of its parent may have been another's for a moment since.
        walk(p, childOwner(parent.owner, parent.name), { orphaned: true, unproven: true }, true);
      }
    }
    return tracked;
  }

  /**
   * Marks what can hold a window of the user's, and what was started from there. A program made for the desktop counts
   * without a window too: it can be starting, or sit in the tray. One that was told to run without any doesn't.
   */
  private async markWindows(tracked: Map<string, TrackedProcess>, raw: readonly RawProcess[]): Promise<void> {
    this.unread = new Set();
    if (!this.opts.source.windowPrograms) return;
    const own = [...tracked.values()].filter((p) => p.owner.sessionId && !p.owner.terminalId && !CONSOLE_HOSTS.has(p.name.toLowerCase())).sort((a, b) => a.startedAt - b.startedAt);
    if (!own.length) return;
    let kinds: Awaited<ReturnType<NonNullable<ProcessSource['windowPrograms']>>>;
    try {
      kinds = await this.opts.source.windowPrograms(own);
    } catch (e) {
      this.opts.log?.('debug', `processes: windows unavailable (${e instanceof Error ? e.message : String(e)})`);
      kinds = new Map();
    }
    // Without Node, the app runs its own MCP servers with itself, which is a program for the desktop.
    const app = raw.find((p) => p.pid === this.opts.rootPid)?.name;
    const byPid = new Map(own.map((p) => [p.pid, p]));
    const headless = new Set<TrackedProcess>();
    const seen = new Set<TrackedProcess>();
    // Parents first: two can have started in the same millisecond.
    const mark = (p: TrackedProcess): void => {
      if (seen.has(p)) return;
      seen.add(p);
      const kind = kinds.get(p.pid);
      // The app started this itself, for the session, or it is what that launcher starts: a harness runs in a console.
      if (this.claims.get(p.pid)?.startedAt === p.startedAt || p.owner.harness && kind !== 'window' && kind !== 'gui') return;
      const above = byPid.get(p.ppid);
      const parent = above && startedUnder(p, above) ? above : undefined;
      if (parent) mark(parent);
      const args = splitCommandLine(p.command ?? '');
      // What follows a lone `--` is the name of a file.
      if (args.slice(0, args.includes('--') ? args.indexOf('--') : undefined).some((arg) => /^--headless(?:=|$)/.test(arg)) || parent && headless.has(parent) && parent.name === p.name) headless.add(p);
      if (kind === 'window' || kind === 'gui' && !headless.has(p) && !(p.name === app && isMcpInfrastructure(p)) || parent?.windowed || this.known.get(processKey(p))?.windowed) {
        p.windowed = true;
        if (p.owner.sessionId) this.withWindows.add(p.owner.sessionId);
      } else if (!kind || parent && this.unread.has(processKey(parent))) this.unread.add(processKey(p));
    };
    for (const p of own) mark(p);
    for (const p of own) if (this.jobOnly.has(processKey(p)) && this.withWindows.has(p.owner.sessionId ?? '')) p.unproven = true;
  }

  /** Windows reads command lines separately; each is read once per process and cached. */
  private async fillCommands(tracked: Map<string, TrackedProcess>): Promise<void> {
    const missing = [...tracked.values()].filter((p) => p.command === undefined && !CONSOLE_HOSTS.has(p.name.toLowerCase()));
    if (!missing.length) return;
    try {
      const lines = await this.opts.source.commandLines(missing.map((p) => p.pid));
      for (const p of missing) {
        const line = lines.get(p.pid);
        if (line === undefined) continue;
        p.command = line;
        this.commands.set(processKey(p), line);
      }
    } catch (e) {
      this.opts.log?.('debug', `processes: command lines unavailable (${e instanceof Error ? e.message : String(e)})`);
    }
  }

  private pruneClaims(raw: RawProcess[], at: number): void {
    const alive = new Map(raw.map((p) => [p.pid, p]));
    for (const [pid, claim] of this.claims) {
      const p = alive.get(pid);
      if (claim.startedAt !== undefined ? !p || p.startedAt !== claim.startedAt : at - claim.at > CLAIM_TTL_MS) this.claims.delete(pid);
    }
  }

  private save(processes: TrackedProcess[]): void {
    const file = this.opts.registryFile;
    if (!file) return;
    const signature = processes.map((p) => `${processKey(p)}${p.unproven || p.windowed ? '?' : ''}${JSON.stringify(p.owner)}`).join(',');
    if (signature === this.savedSignature) return;
    this.savedSignature = signature;
    const registry: Registry = {
      version: 1,
      savedAt: this.now(),
      marks: 1,
      processes: processes.filter((p) => p.startedAt).map((p) => ({ pid: p.pid, ppid: p.ppid, startedAt: p.startedAt, name: p.name, command: p.command, owner: p.owner, ...(p.unproven || p.windowed ? { unproven: true } : {}) }))
    };
    this.saving = writeJson(file, registry).catch((e: unknown) => {
      // Forget what was saved, so the next sample writes again instead of trusting a failed write.
      if (this.savedSignature === signature) this.savedSignature = undefined;
      this.opts.log?.('warn', `processes: could not save the process list (${e instanceof Error ? e.message : String(e)})`);
    });
  }
}

/**
 * Children work for the same session or terminal; a label names only the root that was started. What a harness starts
 * is not the harness, unless that is only the script that launches it (`pi.cmd`).
 */
function childOwner(owner: ProcessOwner, parentName: string): ProcessOwner {
  const { label: _label, harness, ...rest } = owner;
  return harness && /^(?:cmd\.exe|(?:ba|da|z)?sh(?:\.exe)?)$/i.test(parentName) ? { ...rest, harness } : rest;
}

function childMap(raw: RawProcess[]): Map<number, RawProcess[]> {
  const children = new Map<number, RawProcess[]>();
  for (const p of raw) {
    if (p.pid === p.ppid) continue;
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid)!.push(p);
  }
  return children;
}

function hasCreationTime(process: ProcessTarget): boolean {
  return Number.isSafeInteger(process.startedAt) && process.startedAt > 0;
}

/** A child cannot predate its parent. An unreadable timestamp cannot establish either identity. */
function startedUnder(child: ProcessTarget, parent: ProcessTarget): boolean {
  return child.pid !== parent.pid && hasCreationTime(child) && hasCreationTime(parent) && child.startedAt >= parent.startedAt;
}
