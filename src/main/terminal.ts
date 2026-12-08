/**
 * Terminals for the side panel. Each tab is a real PTY (node-pty: ConPTY on Windows, forkpty
 * elsewhere) that lives in the main process, so a shell survives panel switches and renderer
 * reloads. A headless xterm mirrors every PTY: a renderer that (re)attaches gets an exact snapshot
 * of the screen and scrollback, and title / cwd changes are tracked even while no tab is shown.
 * Snapshots are written to disk on quit and come back as lazy tabs on the next launch.
 */
import { spawn as spawnProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { IPty } from '@lydell/node-pty';
import type * as PtyModule from '@lydell/node-pty';
import type * as HeadlessModule from '@xterm/headless';
import type * as SerializeModule from '@xterm/addon-serialize';
import { FLOW_HIGH_WATER, FLOW_LOW_WATER, baseName, cleanTitle, parseOscCwd, type ShellKind, type ShellOption, type TerminalInfo, type TerminalSettings } from '../shared/terminal';
import { which } from './runtime';
import { scrubInheritedSessionId, withSessionId } from './session-env';
import { errorMessage, shortId } from './util/async';
import { ensureDir, readJson, writeJson } from './util/fs';

// These packages ship CommonJS only; loading them lazily through require keeps both the ESM main
// bundle honest and cold startup free of @xterm/headless until a terminal is actually created or attached.
const require = createRequire(import.meta.url);
let xtermModules: {
  HeadlessTerminal: typeof HeadlessModule.Terminal;
  SerializeAddon: typeof SerializeModule.SerializeAddon;
} | null = null;

function loadXterm(): {
  HeadlessTerminal: typeof HeadlessModule.Terminal;
  SerializeAddon: typeof SerializeModule.SerializeAddon;
} {
  if (!xtermModules) {
    const { Terminal: HeadlessTerminal } = require('@xterm/headless') as typeof HeadlessModule;
    const { SerializeAddon } = require('@xterm/addon-serialize') as typeof SerializeModule;
    xtermModules = { HeadlessTerminal, SerializeAddon };
  }
  return xtermModules;
}

type PtySpawn = typeof PtyModule.spawn;
let ptyModule: typeof PtyModule | null | undefined;
let ptyLoadError = '';

/** node-pty is loaded on first use so an unsupported platform breaks the terminal, not the app. */
function loadPty(): typeof PtyModule {
  if (ptyModule === undefined) {
    try {
      ptyModule = require('@lydell/node-pty') as typeof PtyModule;
    } catch (e) {
      ptyModule = null;
      ptyLoadError = errorMessage(e);
    }
  }
  if (!ptyModule) throw new Error(`The terminal backend (node-pty) failed to load: ${ptyLoadError}`);
  return ptyModule;
}

const isWin = process.platform === 'win32';

export interface ResolvedShell {
  kind: ShellKind;
  name: string;
  file: string;
  args: string[];
}

/** Git for Windows puts git.exe on PATH but usually not bash.exe; derive bin\bash.exe from it or the default install dirs. */
function findGitBash(): string | null {
  const bash = which('bash');
  if (bash && !/\\System32\\/i.test(bash)) return bash; // System32\bash.exe is the WSL launcher
  const git = which('git');
  const candidates = [
    git ? path.join(path.dirname(git), '..', 'bin', 'bash.exe') : '',
    path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Git', 'bin', 'bash.exe')
  ].filter(Boolean);
  for (const c of candidates) if (which(c)) return path.resolve(c);
  return null;
}

/** Shells installed on this machine, in the order 'auto' prefers them. */
export function detectShells(): ShellOption[] {
  const out: ShellOption[] = [];
  const add = (kind: ShellKind, name: string, cmd: string) => {
    const p = which(cmd);
    if (p && !out.some((o) => o.kind === kind)) out.push({ kind, name, path: p });
  };
  if (isWin) {
    add('pwsh', 'PowerShell 7', 'pwsh');
    add('powershell', 'Windows PowerShell', 'powershell');
    add('cmd', 'Command Prompt', process.env.ComSpec || 'cmd.exe');
    const gb = findGitBash();
    if (gb) out.push({ kind: 'gitbash', name: 'Git Bash', path: gb });
    add('wsl', 'WSL', 'wsl');
  } else {
    add('zsh', 'zsh', 'zsh');
    add('bash', 'bash', 'bash');
    add('fish', 'fish', 'fish');
    add('sh', 'sh', 'sh');
  }
  return out;
}

/** Arguments that make the shell interactive with the user's profile loaded, as a terminal app would pass them. */
export function interactiveArgs(kind: ShellKind, platform: string = process.platform): string[] {
  switch (kind) {
    case 'pwsh':
    case 'powershell':
      return ['-NoLogo'];
    case 'gitbash':
      return ['--login', '-i'];
    case 'bash':
    case 'zsh':
    case 'fish':
    case 'sh':
      return platform === 'darwin' ? ['-l'] : [];
    default:
      return [];
  }
}

export function resolveShell(ts: TerminalSettings, override?: ShellKind, shells: ShellOption[] = detectShells()): ResolvedShell {
  const kind = override ?? ts.shell;
  if (kind === 'custom') {
    const file = ts.customShellPath.trim();
    if (file) return { kind, name: baseName(file).replace(/\.exe$/i, ''), file, args: ts.customShellArgs };
  }
  if (kind === 'auto' || kind === 'custom') {
    if (!isWin && process.env.SHELL) {
      const file = process.env.SHELL;
      const name = baseName(file);
      const k = (['bash', 'zsh', 'fish', 'sh'] as const).find((s) => s === name) ?? 'sh';
      return { kind: k, name, file, args: interactiveArgs(k) };
    }
  } else {
    const found = shells.find((s) => s.kind === kind);
    if (found) return { kind: found.kind, name: found.name, file: found.path, args: interactiveArgs(found.kind) };
  }
  const first = shells[0];
  if (first) return { kind: first.kind, name: first.name, file: first.path, args: interactiveArgs(first.kind) };
  return isWin ? { kind: 'cmd', name: 'Command Prompt', file: process.env.ComSpec || 'cmd.exe', args: [] } : { kind: 'sh', name: 'sh', file: '/bin/sh', args: [] };
}

/** The PTY's environment: the app's, minus Electron's node-mode switch, plus what terminals advertise. */
export function terminalEnv(base: NodeJS.ProcessEnv, version: string, sessionId?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE' && k !== 'ELECTRON_NO_ATTACH_CONSOLE') env[k] = v;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'vocs-code';
  env.TERM_PROGRAM_VERSION = version;
  env.VOCS_CODE = '1';
  if (sessionId) return withSessionId(env, sessionId);
  scrubInheritedSessionId(env);
  return env;
}

/** Best-effort termination of the shell and everything under it. */
function killProcessTree(p: IPty): void {
  try {
    if (!Number.isSafeInteger(p.pid) || p.pid <= 0) throw new Error('Shell PID is not yet available');
    if (isWin) spawnProcess('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => undefined);
    else process.kill(-p.pid, 'SIGKILL'); // node-pty makes the shell a group leader
  } catch {
    /* already gone, or not a group leader */
  }
  try {
    p.kill();
  } catch {
    /* already gone */
  }
}

export interface TerminalManagerDeps {
  /** Directory for persisted screens (userData/terminals). */
  dir: string;
  settings: () => TerminalSettings;
  version: string;
  /** A terminal belongs to a session and starts in its working directory; undefined = no such session. */
  cwdOf: (sessionId: string) => string | undefined;
  /** Test seam: avoids sending OS signals to fake PIDs. */
  killTree?: (pty: IPty) => void;
  push: (channel: 'push:terminalData' | 'push:terminalsChanged', payload: unknown) => void;
  log: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  /** Test seam: replaces node-pty's spawn. */
  spawn?: PtySpawn;
}

/** A remote viewer of one terminal (docs/REMOTE-ACCESS.md P3.5): it sees every chunk the screen
 *  mirror sees, independent of the desktop renderer's attach and flow control, so a slow viewer
 *  can never pause the shell the desktop is using. */
export interface TerminalWatcher {
  /** One PTY chunk; `seq` orders it against a snapshot, exactly like `push:terminalData`. */
  data(seq: number, data: string): void;
  /** The desktop resized the terminal; a viewer renders at the desktop's geometry. */
  resize(cols: number, rows: number): void;
  /** The screen was cleared (`closed` false: take a fresh snapshot) or the tab is gone. */
  reset(closed: boolean): void;
}

/** The screen as it is right now plus the seq of the last chunk in it, at the desktop's geometry. */
export interface TerminalSnapshot {
  snapshot: string;
  seq: number;
  cols: number;
  rows: number;
  info: TerminalInfo;
}

export interface TerminalActivity {
  terminalId: string;
  sessionId: string;
  pid?: number;
  state: 'live' | 'closing';
}

/** A started shell, kept apart from its tab: it stays in `activity()` until it exits. */
interface TerminalResource {
  activity: TerminalActivity;
  pty: IPty;
  rootExited: boolean;
}

interface Persisted {
  info: TerminalInfo;
  cols: number;
  rows: number;
  snapshot: string;
}

interface Term {
  info: TerminalInfo;
  pty: IPty | null;
  resource?: TerminalResource;
  /** Executable of the running shell, so its self-announced title can be told from a program's. */
  shellFile: string;
  /** Generation of the current PTY; handlers of a killed predecessor must not touch the record. */
  gen: number;
  /** Null until first attach/read/spawn so restored tabs never parse scrollback during startup. */
  screen: HeadlessModule.Terminal | null;
  serializer: SerializeModule.SerializeAddon | null;
  /** Raw serialized screen carried from disk until `screen` is hydrated (or persisted untouched). */
  pendingSnapshot?: string;
  cols: number;
  rows: number;
  /** Count of chunks fed so far; every push carries its seq so an attaching renderer can skip what its snapshot already has. */
  seq: number;
  attached: boolean;
  unacked: number;
  paused: boolean;
  /** Input that arrived before a restored tab's shell started; flushed into the PTY at spawn. */
  pendingInput: string[];
  disposables: { dispose(): void }[];
  /** Remote viewers (P3.5); they never touch `attached`, `unacked` or `paused`. */
  watchers: Set<TerminalWatcher>;
  /** Settles pending snapshots when the tab closes, since a disposed screen never drains. */
  closed: Promise<never>;
  markClosed: () => void;
}

export class TerminalManager {
  private terms = new Map<string, Term>();
  /** Tabs are disposable UI; a shell outlives close/restart until it exits. */
  private resources = new Set<TerminalResource>();
  /** Renderer reloads can request overlapping attaches; serialize each terminal's snapshot drain. */
  private attachChains = new Map<string, Promise<{ snapshot: string; seq: number; info: TerminalInfo }>>();
  private listTimer: NodeJS.Timeout | null = null;

  constructor(private deps: TerminalManagerDeps) {}

  list(): TerminalInfo[] {
    return [...this.terms.values()].map((t) => ({ ...t.info }));
  }

  /** Shells that have not exited yet, including those of closed tabs and superseded shells. */
  activity(sessionId?: string): TerminalActivity[] {
    return [...this.resources]
      .filter((r) => sessionId === undefined || r.activity.sessionId === sessionId)
      .map((r) => ({ ...r.activity, pid: r.pty.pid || r.activity.pid }));
  }

  shells(): ShellOption[] {
    return detectShells();
  }

  create(sessionId: string, opts: { shell?: ShellKind; cols?: number; rows?: number } = {}): TerminalInfo {
    const cwd = this.deps.cwdOf(sessionId);
    if (!cwd) throw new Error('Session not found');
    const shell = resolveShell(this.deps.settings(), opts.shell);
    const id = shortId('t_');
    const info: TerminalInfo = { id, sessionId, title: shell.name, shell: shell.kind, shellName: shell.name, cwd, createdAt: Date.now() };
    const t = this.newTerm(info, opts.cols ?? 80, opts.rows ?? 24);
    this.ensureScreen(t);
    try {
      this.spawnInto(t, shell);
    } catch (e) {
      // A post-spawn setup failure still owns the process, even though no tab was inserted.
      t.gen++;
      for (const r of this.resources) if (r.activity.terminalId === id) this.stopResource(r);
      for (const d of t.disposables) d.dispose();
      t.screen?.dispose();
      throw e;
    }
    this.terms.set(id, t);
    this.pushList();
    return { ...info };
  }

  /**
   * A renderer starts showing a terminal: returns the screen as it is right now plus the seq of the
   * last chunk in it. Restored tabs get their shell here, on first sight.
   */
  async attach(id: string, cols: number, rows: number): Promise<{ snapshot: string; seq: number; info: TerminalInfo }> {
    const previous = this.attachChains.get(id) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(() => this.attachOnce(id, cols, rows));
    this.attachChains.set(id, run);
    try {
      return await run;
    } finally {
      if (this.attachChains.get(id) === run) this.attachChains.delete(id);
    }
  }

  private async attachOnce(id: string, cols: number, rows: number): Promise<{ snapshot: string; seq: number; info: TerminalInfo }> {
    const t = this.must(id);
    if (cols > 0 && rows > 0) this.resize(id, cols, rows);
    const { screen, serializer } = this.ensureScreen(t);
    if (!t.pty && t.info.restored) {
      this.feed(t, '\r\n\x1b[2m─── restored from the previous session ───\x1b[0m\r\n');
      try {
        this.spawnInto(t, resolveShell(this.deps.settings(), t.info.shell));
      } catch (e) {
        // spawnInto already logged the cause; the tab shows it too so the user is not left with a blank screen.
        this.feed(t, `\x1b[31m${errorMessage(e)}\x1b[0m\r\n`);
        t.info.exit = { code: -1 };
      }
      this.pushList();
    }
    // Nothing may reach the screen between the drain and the snapshot, or the renderer would see it twice.
    t.attached = false;
    t.pty?.pause();
    await new Promise<void>((r) => screen.write('', r));
    if (this.terms.get(id) !== t) throw new Error('Terminal not found');
    const snapshot = serializer.serialize({ scrollback: this.deps.settings().scrollback });
    const seq = t.seq;
    t.attached = true;
    t.unacked = 0;
    t.paused = false;
    t.pty?.resume();
    return { snapshot, seq, info: { ...t.info } };
  }

  /**
   * A read-only, plain-text view of a terminal for a paired browser (docs/REMOTE-ACCESS.md P3.5,
   * read-only first): the last `maxLines` rows of scrollback and screen once pending output has
   * reached the headless screen. It never attaches, pauses, resizes or spawns, so a remote viewer
   * cannot disturb the desktop's own view, its flow control or a restored tab's lazy shell.
   */
  async screenText(id: string, maxLines = 200): Promise<{ info: TerminalInfo; lines: string[]; seq: number }> {
    const t = this.must(id);
    const { screen } = this.ensureScreen(t);
    await new Promise<void>((r) => screen.write('', r));
    if (this.terms.get(id) !== t) throw new Error('Terminal not found');
    const buffer = screen.buffer.active;
    const lines: string[] = [];
    for (let i = Math.max(0, buffer.length - Math.min(Math.max(1, Math.floor(maxLines)), 1000)); i < buffer.length; i++) {
      lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
    }
    // The blank rows under the prompt are screen, not output.
    while (lines.length && !lines[lines.length - 1]) lines.pop();
    return { info: { ...t.info }, lines, seq: t.seq };
  }

  /**
   * Adds a remote viewer. Register it before taking a snapshot: chunks fed in between reach the
   * watcher with a seq above the snapshot's, so the viewer applies exactly what the snapshot lacks.
   * Returns the function that removes it.
   */
  watch(id: string, watcher: TerminalWatcher): () => void {
    const t = this.must(id);
    t.watchers.add(watcher);
    return () => { t.watchers.delete(watcher); };
  }

  /**
   * A remote viewer's snapshot: serialized at the moment every chunk up to `seq` has been parsed,
   * without pausing the shell or touching the desktop renderer's attach. `scrollback` bounds the
   * history so it fits a relay frame. Never spawns a restored tab's shell.
   */
  async snapshot(id: string, scrollback: number): Promise<TerminalSnapshot> {
    const t = this.must(id);
    const seq = t.seq;
    const { screen, serializer } = this.ensureScreen(t);
    // The callback of an empty write runs right after every earlier chunk is parsed and before any
    // later one, so the serialized screen holds chunks 1..seq exactly.
    const snapshot = await Promise.race([
      new Promise<string>((resolve) => screen.write('', () => resolve(serializer.serialize({ scrollback: Math.max(0, Math.floor(scrollback)) })))),
      t.closed
    ]);
    return { snapshot, seq, cols: t.cols, rows: t.rows, info: { ...t.info } };
  }

  detach(id: string): void {
    const t = this.terms.get(id);
    if (t) this.release(t);
  }

  /** The renderer is reloading or gone: stop pushing and let paused shells run. */
  detachAll(): void {
    for (const t of this.terms.values()) this.release(t);
  }

  input(id: string, data: string): void {
    const t = this.terms.get(id);
    if (!t) return; // the tab closed; a late renderer call must not reject
    if (t.pty) t.pty.write(data);
    else if (t.info.restored) t.pendingInput.push(data); // no shell yet: it starts on first attach
  }

  resize(id: string, cols: number, rows: number): void {
    const t = this.terms.get(id);
    if (!t) return;
    cols = Math.max(2, Math.floor(cols));
    rows = Math.max(1, Math.floor(rows));
    if (cols === t.cols && rows === t.rows) return;
    t.cols = cols;
    t.rows = rows;
    t.screen?.resize(cols, rows);
    this.notify(t, (w) => w.resize(cols, rows));
    try {
      t.pty?.resize(cols, rows);
    } catch {
      /* the process may be exiting */
    }
  }

  ack(id: string, chars: number): void {
    const t = this.terms.get(id);
    if (!t) return;
    t.unacked = Math.max(0, t.unacked - chars);
    if (t.paused && t.unacked < FLOW_LOW_WATER) {
      t.paused = false;
      t.pty?.resume();
    }
  }

  /** Force-kills the shell and its children; the tab stays so the output can still be read. */
  kill(id: string): void {
    const t = this.must(id);
    if (!t.pty) return;
    this.deps.log('info', `terminal ${id} (${t.info.shellName}, pid ${t.info.pid ?? '?'}): killing the shell and its process tree`);
    if (t.resource) this.stopResource(t.resource);
  }

  /** Starts a fresh shell in the same tab, in the directory the old one reported last. */
  async restart(id: string): Promise<TerminalInfo> {
    const t = this.must(id);
    this.deps.log('info', `terminal ${id} (${t.info.shellName}): restart requested`);
    t.gen++; // the old exit handler must not close or annotate the tab
    t.pty = null;
    for (const r of [...this.resources]) if (r.activity.terminalId === id) this.stopResource(r);
    this.feed(t, '\r\n\x1b[2m─── restarted ───\x1b[0m\r\n');
    try {
      this.spawnInto(t, resolveShell(this.deps.settings(), t.info.shell));
    } catch (e) {
      t.info.exit = { code: -1 };
      this.pushList();
      throw e;
    }
    this.pushList();
    return { ...t.info };
  }

  async close(id: string): Promise<void> {
    const t = this.terms.get(id);
    if (!t) return;
    this.terms.delete(id);
    this.attachChains.delete(id);
    t.attached = false;
    t.gen++;
    t.markClosed();
    this.notify(t, (w) => w.reset(true));
    t.watchers.clear();
    for (const r of [...this.resources]) if (r.activity.terminalId === id) this.stopResource(r);
    for (const d of t.disposables) d.dispose();
    t.screen?.dispose();
    this.pushList();
    this.deps.log('debug', `terminal ${id} (${t.info.shellName}) closed`);
    await fs.rm(this.file(id), { force: true }).catch((e) => this.deps.log('debug', `terminal ${id}: could not remove its snapshot file: ${errorMessage(e)}`));
  }

  clear(id: string): void {
    const t = this.must(id);
    if (t.screen) t.screen.clear();
    else t.pendingSnapshot = '';
    this.notify(t, (w) => w.reset(false));
  }

  rename(id: string, title: string): TerminalInfo {
    const t = this.must(id);
    const v = title.trim();
    t.info.title = v || t.info.shellName;
    t.info.customTitle = !!v;
    this.pushList();
    return { ...t.info };
  }

  /** Closes a session's terminals and waits briefly for the shells to exit, so a worktree can be removed afterwards. */
  async closeForSession(sessionId: string): Promise<void> {
    const mine = [...this.terms.values()].filter((t) => t.info.sessionId === sessionId);
    if (!mine.length) return;
    const exits = mine.map(
      (t) =>
        new Promise<void>((resolve) => {
          if (!t.pty) return resolve();
          const d = t.pty.onExit(() => {
            d.dispose();
            resolve();
          });
        })
    );
    await Promise.all(mine.map((t) => this.close(t.info.id)));
    await Promise.race([Promise.all(exits), new Promise((r) => setTimeout(r, 1500))]);
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.terms.keys()].map((id) => this.close(id)));
  }

  updateSettings(ts: TerminalSettings): void {
    for (const t of this.terms.values()) {
      if (t.screen) t.screen.options.scrollback = ts.scrollback;
    }
  }

  /** Writes every screen to disk so the tabs come back after a restart. Restored tabs go first. */
  async persist(deadline?: number): Promise<void> {
    if (!this.deps.settings().restoreOnStartup) return;
    await ensureDir(this.deps.dir);
    const terms = [...this.terms.values()].sort((a, b) => Number(!!b.info.restored) - Number(!!a.info.restored));
    let warned = false;
    for (const t of terms) {
      if (deadline !== undefined && Date.now() >= deadline) {
        if (!warned) {
          warned = true;
          this.deps.log('warn', `terminal snapshot deadline reached; ${terms.length - terms.indexOf(t)} terminal(s) were not persisted`);
        }
        break;
      }
      let snapshot: string;
      if (t.screen && t.serializer) {
        const screen = t.screen;
        await new Promise<void>((r) => screen.write('', r)); // output still queued in the parser must make it in
        snapshot = t.serializer.serialize({ scrollback: this.deps.settings().scrollback });
      } else {
        // Untouched restored tabs keep their raw snapshot without hydrating a headless screen.
        snapshot = t.pendingSnapshot ?? '';
      }
      const data: Persisted = { info: { ...t.info, pid: undefined, exit: undefined, restored: true }, cols: t.cols, rows: t.rows, snapshot };
      await writeJson(this.file(t.info.id), data).catch((e) => this.deps.log('warn', `terminal snapshot failed for ${t.info.id} (${t.info.title}): ${errorMessage(e)}`));
    }
  }

  /** Reads persisted screens into lazy, unhydrated tabs; screens of deleted sessions are dropped. */
  async load(): Promise<void> {
    let files: string[] = [];
    try {
      files = await fs.readdir(this.deps.dir);
    } catch (e) {
      // No directory yet on a fresh profile; anything else means the snapshots are unreachable.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') this.deps.log('warn', `could not read persisted terminals from ${this.deps.dir}: ${errorMessage(e)}`);
      return;
    }
    // Earlier builds kept process-ownership records beside the snapshots; nothing reads them now.
    await Promise.all(
      files
        .filter((f) => f.endsWith('.owner') || f === 'process-ownership')
        .map((f) => {
          const full = path.join(this.deps.dir, f);
          return fs.rm(full, { recursive: true, force: true }).catch((err) => this.deps.log('debug', `could not remove legacy terminal ownership record ${full}: ${errorMessage(err)}`));
        })
    );
    const restore = this.deps.settings().restoreOnStartup;
    let restored = 0;
    let dropped = 0;
    const jsonFiles = files.filter((f) => f.endsWith('.json'));
    const loadedEntries = await Promise.all(
      jsonFiles.map(async (f) => {
        const full = path.join(this.deps.dir, f);
        const data = await readJson<Persisted | undefined>(full, undefined, { log: this.deps.log });
        return { full, data };
      })
    );
    for (const { full, data } of loadedEntries) {
      if (!restore || !data?.info?.id || !this.deps.cwdOf(data.info.sessionId)) {
        dropped++;
        await fs.rm(full, { force: true }).catch((err) => this.deps.log('debug', `could not remove stale terminal snapshot ${full}: ${errorMessage(err)}`));
        continue;
      }
      const t = this.newTerm({ ...data.info, pid: undefined, exit: undefined, restored: true }, data.cols || 80, data.rows || 24, data.snapshot ?? '');
      t.seq = 1;
      this.terms.set(t.info.id, t);
      restored++;
    }
    if (restored || dropped) {
      this.deps.log('info', `restored ${restored} terminal tab(s) from the previous run${dropped ? `; dropped ${dropped} snapshot(s) ${restore ? 'whose session no longer exists' : 'because restore on startup is off'}` : ''}`);
    }
  }

  /** App quit: persist, then take the shells down with us. */
  async shutdown(deadline?: number): Promise<void> {
    await this.persist(deadline);
    for (const t of this.terms.values()) {
      t.attached = false;
      t.gen++;
    }
    for (const r of [...this.resources]) this.stopResource(r);
  }

  private newTerm(info: TerminalInfo, cols: number, rows: number, pendingSnapshot?: string): Term {
    let markClosed = (): void => undefined;
    const closed = new Promise<never>((_, reject) => { markClosed = () => reject(new Error('Terminal not found')); });
    closed.catch(() => undefined); // nobody may be waiting on a snapshot when the tab closes
    return {
      info,
      pty: null,
      shellFile: '',
      gen: 0,
      screen: null,
      serializer: null,
      pendingSnapshot,
      cols,
      rows,
      seq: 0,
      attached: false,
      unacked: 0,
      paused: false,
      pendingInput: [],
      disposables: [],
      watchers: new Set(),
      closed,
      markClosed
    };
  }

  private ensureScreen(t: Term): { screen: HeadlessModule.Terminal; serializer: SerializeModule.SerializeAddon } {
    if (t.screen && t.serializer) return { screen: t.screen, serializer: t.serializer };
    const { HeadlessTerminal, SerializeAddon } = loadXterm();
    const screen = new HeadlessTerminal({ cols: t.cols, rows: t.rows, scrollback: this.deps.settings().scrollback, allowProposedApi: true });
    const serializer = new SerializeAddon();
    screen.loadAddon(serializer);
    t.screen = screen;
    t.serializer = serializer;
    t.disposables.push(
      screen.onTitleChange((raw) => {
        if (t.info.customTitle) return;
        const title = cleanTitle(raw, t.shellFile, t.info.shellName);
        if (title === t.info.title) return;
        t.info.title = title;
        this.pushListSoon();
      }),
      screen.parser.registerOscHandler(7, (data) => this.onCwd(t, parseOscCwd(7, data, process.platform))),
      screen.parser.registerOscHandler(9, (data) => this.onCwd(t, parseOscCwd(9, data, process.platform)))
    );
    if (t.pendingSnapshot !== undefined) {
      const initial = t.pendingSnapshot;
      t.pendingSnapshot = undefined;
      if (initial) screen.write(initial);
    }
    return { screen, serializer };
  }

  private onCwd(t: Term, cwd: string | undefined): boolean {
    if (!cwd) return false;
    if (cwd !== t.info.cwd) {
      t.info.cwd = cwd;
      this.pushListSoon();
    }
    return true;
  }

  private spawnInto(t: Term, shell: ResolvedShell): void {
    let spawn: PtySpawn;
    try {
      spawn = this.deps.spawn ?? loadPty().spawn;
    } catch (e) {
      // Every terminal on this machine is broken, not just this tab: that is an error, not a warning.
      this.deps.log('error', errorMessage(e));
      throw e;
    }
    let proc: IPty;
    try {
      proc = spawn(shell.file, shell.args, { name: 'xterm-256color', cols: t.cols, rows: t.rows, cwd: t.info.cwd, env: terminalEnv(process.env, this.deps.version, t.info.sessionId) });
    } catch (e) {
      const message = `Could not start ${shell.name} (${shell.file}) in ${t.info.cwd}: ${errorMessage(e)}`;
      this.deps.log('warn', `terminal ${t.info.id}: ${message}`);
      throw new Error(message);
    }
    t.resource = this.trackResource(t, proc);
    this.deps.log('debug', `terminal ${t.info.id}: started ${shell.name} (${shell.file}) pid ${proc.pid || '?'} in ${t.info.cwd}`);
    const gen = ++t.gen;
    t.pty = proc;
    t.shellFile = shell.file;
    // ConPTY reports the pid only once the pseudo console has connected, so it is re-read with the first output.
    t.info.pid = proc.pid || undefined;
    t.info.exit = undefined;
    t.info.restored = false;
    t.info.shell = shell.kind;
    t.info.shellName = shell.name;
    if (!t.info.customTitle) t.info.title = shell.name;
    proc.onData((data) => {
      if (t.gen !== gen) return;
      if (proc.pid && t.info.pid !== proc.pid) {
        t.info.pid = proc.pid;
        this.pushListSoon();
      }
      this.feed(t, data);
    });
    proc.onExit(({ exitCode, signal }) => {
      if (t.gen !== gen) return;
      t.pty = null;
      t.info.pid = undefined;
      t.info.exit = { code: exitCode, signal: signal || undefined };
      if (exitCode === 0 && !signal) {
        // A typed `exit` closes the tab, as in any terminal app; failures stay readable.
        void this.close(t.info.id).catch((error) => this.deps.log('warn', `terminal ${t.info.id}: ${errorMessage(error)}`));
        return;
      }
      this.deps.log('info', `terminal ${t.info.id} (${shell.name}) exited with code ${exitCode}${signal ? `, signal ${signal}` : ''}`);
      this.feed(t, `\r\n\x1b[2m[process exited with code ${exitCode}${signal ? `, signal ${signal}` : ''}]\x1b[0m\r\n`);
      this.pushList();
    });
    // Type-ahead: input meant for a restored tab is written as soon as its shell exists.
    if (t.pendingInput.length) {
      const queued = t.pendingInput.join('');
      t.pendingInput.length = 0;
      proc.write(queued);
    }
  }

  private trackResource(t: Term, pty: IPty): TerminalResource {
    const r: TerminalResource = { activity: { terminalId: t.info.id, sessionId: t.info.sessionId, pid: pty.pid || undefined, state: 'live' }, pty, rootExited: false };
    this.resources.add(r);
    // This listener is independent of t.gen and survives tab disposal/restart.
    const exit = pty.onExit(() => {
      r.rootExited = true;
      this.resources.delete(r);
      exit.dispose();
    });
    return r;
  }

  /** The terminal app's best-effort tree kill. The shell leaves activity() when it exits. */
  private stopResource(r: TerminalResource): void {
    // Never signal a PID after observing its exit: it could already belong to another app.
    if (!this.resources.has(r) || r.rootExited) return;
    r.activity.state = 'closing';
    (this.deps.killTree ?? killProcessTree)(r.pty);
  }

  private feed(t: Term, data: string): void {
    t.seq++;
    this.ensureScreen(t).screen.write(data);
    if (t.watchers.size) this.notify(t, (w) => w.data(t.seq, data));
    if (!t.attached) return;
    this.deps.push('push:terminalData', { terminalId: t.info.id, seq: t.seq, data });
    t.unacked += data.length;
    if (!t.paused && t.unacked > FLOW_HIGH_WATER && t.pty) {
      t.paused = true;
      t.pty.pause();
    }
  }

  /** A throwing remote viewer must not break the PTY's data path or the desktop's own view. */
  private notify(t: Term, call: (w: TerminalWatcher) => void): void {
    for (const w of [...t.watchers]) {
      try {
        call(w);
      } catch (e) {
        this.deps.log('warn', `terminal ${t.info.id}: a remote viewer failed: ${errorMessage(e)}`);
      }
    }
  }

  private release(t: Term): void {
    t.attached = false;
    t.unacked = 0;
    if (t.paused) {
      t.paused = false;
      t.pty?.resume();
    }
  }

  private file(id: string): string {
    return path.join(this.deps.dir, `${id}.json`);
  }

  private pushList(): void {
    if (this.listTimer) {
      clearTimeout(this.listTimer);
      this.listTimer = null;
    }
    this.deps.push('push:terminalsChanged', this.list());
  }

  /** Title and cwd updates arrive with every prompt; coalesce them. */
  private pushListSoon(): void {
    if (this.listTimer) return;
    this.listTimer = setTimeout(() => {
      this.listTimer = null;
      this.pushList();
    }, 150);
  }

  private must(id: string): Term {
    const t = this.terms.get(id);
    if (!t) throw new Error('Terminal not found');
    return t;
  }
}
