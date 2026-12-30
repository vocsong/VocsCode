/**
 * Regression tests for the structured NDJSON diagnostics logger, main-process instrumentation,
 * redacted bundle builder, and owner-gated `app:exportDiagnostics` IPC handler.
 */
import fsSync, { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  buildDiagnosticsBundle,
  DiagnosticsLogger,
  exportDiagnosticsBundle,
  type DiagnosticEvent
} from '../src/main/diagnostics';
import { watchEventLoop } from '../src/main/diag';
import { createHandlerRegistry, type DesktopBridge } from '../src/main/handlers';
import { SessionStore } from '../src/main/store';
import { SettingsStore } from '../src/main/settings';
import type { AnalyticsStore } from '../src/main/analytics';
import type { RuntimeResolver } from '../src/main/runtime';
import type { SearchIndex } from '../src/main/search';
import type { SecretStore } from '../src/main/secrets';
import type { SessionManager } from '../src/main/session-manager';
import type { TerminalManager } from '../src/main/terminal';
import type { SessionMeta } from '../src/shared/types';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true }).catch(() => undefined)));
});

function tmpDir(prefix: string): string {
  const d = fsSync.mkdtempSync(path.join(os.tmpdir(), `vocs-diag-${prefix}-`));
  dirs.push(d);
  return d;
}

async function readEvents(file: string): Promise<DiagnosticEvent[]> {
  const text = await fs.readFile(file, 'utf8');
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as DiagnosticEvent);
}

describe('DiagnosticsLogger', () => {
  it('writes typed NDJSON events, filters debug unless enabled, and records span timings', async () => {
    const dir = tmpDir('ndjson');
    const logger = new DiagnosticsLogger(dir, { debug: false, run: 'run_test_1' });

    logger.emit({ level: 'debug', subsystem: 'boot', event: 'boot.debug_ignored' });
    logger.emit({
      level: 'info',
      subsystem: 'boot',
      event: 'boot.start',
      sessionId: 's_1',
      turnId: 't_1',
      jobId: 'j_1',
      traceId: 'tr_1',
      durationMs: 12.6,
      ok: true,
      meta: { count: 3, active: true, note: 'ready', missing: null }
    });

    const result = await logger.span({ subsystem: 'storage', event: 'storage.load_test', meta: { phase: 'init' } }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return 42;
    });
    expect(result).toBe(42);

    await expect(logger.span({ subsystem: 'sqlite', event: 'sqlite.query_fail' }, async () => {
      throw new Error('failed with sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789');
    })).rejects.toThrow(/failed with/);

    await logger.close();
    // Emits after close are ignored cleanly.
    logger.emit({ level: 'info', subsystem: 'boot', event: 'boot.after_close' });
    await logger.flush();

    const events = await readEvents(path.join(dir, 'diagnostics.jsonl'));
    expect(events.map((e) => e.event)).toEqual(['boot.start', 'storage.load_test', 'sqlite.query_fail']);
    expect(events[0]).toMatchObject({
      run: 'run_test_1',
      level: 'info',
      subsystem: 'boot',
      event: 'boot.start',
      sessionId: 's_1',
      turnId: 't_1',
      jobId: 'j_1',
      traceId: 'tr_1',
      durationMs: 13,
      ok: true,
      meta: { count: 3, active: true, note: 'ready', missing: null }
    });
    expect(Date.parse(events[0].ts)).not.toBeNaN();
    expect(events[1]).toMatchObject({ subsystem: 'storage', event: 'storage.load_test', ok: true, meta: { phase: 'init' } });
    expect(events[1].durationMs).toBeGreaterThanOrEqual(0);
    expect(events[2]).toMatchObject({ level: 'error', subsystem: 'sqlite', event: 'sqlite.query_fail', ok: false });
    expect(events[2].meta?.error).toBe('failed with [redacted]');
  });

  it('scrubs secrets and sensitive keys and caps long strings', async () => {
    const dir = tmpDir('redact');
    const logger = new DiagnosticsLogger(dir, { debug: true, run: 'run_redact' });
    const longDetail = `prefix-${'x'.repeat(800)}-sk-proj-abcdefghijklmnopqrstuvwxyz0123456789`;

    logger.emit({
      level: 'warn',
      subsystem: 'harness',
      event: 'harness.stderr Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
      meta: {
        apiKey: 'plain-key-value',
        prompt: 'super secret user prompt text',
        transcript: 'raw assistant transcript body',
        token: 'raw-token-value',
        message: 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef123456 and password=hunter2hunter2',
        detail: longDetail
      }
    });
    await logger.close();

    const raw = await fs.readFile(path.join(dir, 'diagnostics.jsonl'), 'utf8');
    expect(raw).not.toContain('plain-key-value');
    expect(raw).not.toContain('super secret user prompt text');
    expect(raw).not.toContain('raw assistant transcript body');
    expect(raw).not.toContain('raw-token-value');
    expect(raw).not.toContain('ghp_');
    expect(raw).not.toContain('hunter2hunter2');
    expect(raw).not.toContain('eyJhbGci');
    expect(raw).not.toContain('sk-proj-');

    const [event] = await readEvents(path.join(dir, 'diagnostics.jsonl'));
    expect(event.event).toBe('harness.stderr Bearer [redacted]');
    expect(event.meta?.apiKey).toBe('[redacted]');
    expect(event.meta?.prompt).toBe('[redacted]');
    expect(event.meta?.transcript).toBe('[redacted]');
    expect(event.meta?.token).toBe('[redacted]');
    expect(event.meta?.message).toBe('[redacted] and password=[redacted]');
    const detail = event.meta?.detail;
    expect(typeof detail).toBe('string');
    expect(typeof detail === 'string' ? detail.length : 0).toBeLessThanOrEqual(512);
  });

  it('rotates files at maxBytes and retains at most maxFiles', async () => {
    const dir = tmpDir('rotate');
    const logger = new DiagnosticsLogger(dir, { maxBytes: 256, maxFiles: 4, run: 'run_rot' });

    for (let i = 0; i < 30; i++) {
      logger.emit({
        level: 'info',
        subsystem: 'storage',
        event: 'storage.tick',
        meta: { seq: i, pad: 'a'.repeat(40) }
      });
    }
    await logger.close();

    const files = (await fs.readdir(dir)).sort();
    expect(files).toEqual([
      'diagnostics.jsonl',
      'diagnostics.jsonl.1',
      'diagnostics.jsonl.2',
      'diagnostics.jsonl.3'
    ]);
    const latest = await readEvents(path.join(dir, 'diagnostics.jsonl'));
    expect(latest.at(-1)?.meta?.seq).toBe(29);
  });

  it('enforces bounded backpressure and logs a dropped-events warning', async () => {
    const dir = tmpDir('backpressure');
    const logger = new DiagnosticsLogger(dir, { maxQueueSize: 4, run: 'run_bp' });

    for (let i = 0; i < 25; i++) {
      logger.emit({ level: 'info', subsystem: 'ipc', event: 'ipc.burst', meta: { i } });
    }
    expect(logger.stats().queued).toBeLessThanOrEqual(4);
    expect(logger.stats().droppedTotal).toBeGreaterThan(0);

    await logger.close();
    const events = await readEvents(path.join(dir, 'diagnostics.jsonl'));
    const dropEvent = events.find((e) => e.event === 'diagnostics.dropped');
    expect(dropEvent).toBeTruthy();
    expect(dropEvent?.level).toBe('warn');
    expect(dropEvent?.subsystem).toBe('storage');
    expect(Number(dropEvent?.meta?.dropped)).toBe(logger.stats().droppedTotal);
  });
});

describe('main-process diagnostics instrumentation', () => {
  it('emits structured event_loop.stall events from watchEventLoop', async () => {
    vi.useFakeTimers();
    const dir = tmpDir('watchdog');
    const diagnostics = new DiagnosticsLogger(dir, { run: 'run_watch' });
    const log = vi.fn();
    const watch = watchEventLoop(log, 250, 1000, diagnostics);
    try {
      const start = Date.now();
      vi.setSystemTime(start + 1600);
      vi.advanceTimersByTime(250);
    } finally {
      watch.stop();
      vi.useRealTimers();
    }
    await diagnostics.close();

    const events = await readEvents(path.join(dir, 'diagnostics.jsonl'));
    expect(events.some((e) => e.event === 'event_loop.stall' && e.subsystem === 'boot' && e.level === 'warn' && (e.durationMs ?? 0) >= 1000)).toBe(true);
  });

  it('records SessionStore load and index flush timings', async () => {
    const userData = tmpDir('store');
    const logsDir = path.join(userData, 'logs');
    const diagnostics = new DiagnosticsLogger(logsDir, { debug: true, run: 'run_store' });
    const store = new SessionStore(userData, () => undefined, diagnostics);
    await store.load();
    const meta: SessionMeta = {
      id: 's_diag',
      title: 'Diagnostics session',
      createdAt: 1,
      updatedAt: 1,
      config: { harness: 'pi', projectRoot: userData, permissionMode: 'ask' },
      cwd: userData,
      status: 'idle',
      harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
    };
    await store.upsert(meta);
    await diagnostics.close();

    const events = await readEvents(path.join(logsDir, 'diagnostics.jsonl'));
    expect(events.some((e) => e.subsystem === 'storage' && e.event === 'store.load' && e.ok === true)).toBe(true);
    expect(events.some((e) => e.subsystem === 'storage' && e.event === 'store.flush_index' && e.ok === true)).toBe(true);
  });
});

describe('redacted diagnostics bundle & app:exportDiagnostics', () => {
  it('packages recent logs and storage sizes while excluding transcripts, prompts, and secrets', async () => {
    const userData = tmpDir('bundle');
    const logsDir = path.join(userData, 'logs');
    await fs.mkdir(path.join(userData, 'sessions', 's_private'), { recursive: true });
    await fs.mkdir(logsDir, { recursive: true });

    // Seed private files that must NEVER appear in the exported bundle.
    await fs.writeFile(
      path.join(userData, 'sessions', 's_private', 'transcript.jsonl'),
      JSON.stringify({ id: 'm1', kind: 'user', ts: 1, text: 'TOP_SECRET_USER_PROMPT_CANARY' }) + '\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(userData, 'settings.json'),
      JSON.stringify({ theme: 'dark', privateCanary: 'SETTINGS_PRIVATE_CANARY' }),
      'utf8'
    );
    // Seed logs including an unredacted historical secret line to verify defensive scrubbing.
    await fs.writeFile(
      path.join(logsDir, 'main.log'),
      '[2026-12-30T00:00:00.000Z] INFO booted\n[2026-12-30T00:00:01.000Z] WARN leaked sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(logsDir, 'incidents.jsonl'),
      JSON.stringify({ version: '0.14.0', run: 1, counts: { stall: { count: 1, first: 1, last: 1, maxMs: 1200 } } }) + '\n',
      'utf8'
    );

    const diagnostics = new DiagnosticsLogger(logsDir, { run: 'run_bundle' });
    diagnostics.emit({ level: 'info', subsystem: 'boot', event: 'boot.ready', durationMs: 250, ok: true });

    const bundle = await buildDiagnosticsBundle({
      userData,
      appVersion: '0.14.0-test',
      electronVersion: '44.0.0',
      isPackaged: false,
      diagnostics
    });
    const outFile = path.join(userData, 'exported.json');
    const written = await exportDiagnosticsBundle({
      userData,
      appVersion: '0.14.0-test',
      electronVersion: '44.0.0',
      isPackaged: false,
      diagnostics
    }, outFile);
    await diagnostics.close();

    expect(written.path).toBe(outFile);
    expect(written.bytes).toBeGreaterThan(0);

    const raw = await fs.readFile(outFile, 'utf8');
    expect(raw).not.toContain('TOP_SECRET_USER_PROMPT_CANARY');
    expect(raw).not.toContain('SETTINGS_PRIVATE_CANARY');
    expect(raw).not.toContain('s_private');
    expect(raw).not.toContain('sk-ant-');

    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.app.version).toBe('0.14.0-test');
    expect(bundle.logs.diagnostics.some((e) => e.event === 'boot.ready')).toBe(true);
    expect(bundle.logs.incidents).toHaveLength(1);
    expect(bundle.logs.mainLogTail).toEqual([
      '[2026-12-30T00:00:00.000Z] INFO booted',
      '[2026-12-30T00:00:01.000Z] WARN leaked [redacted]'
    ]);
    const sessionsEntry = bundle.storage.entries.find((e) => e.name === 'sessions');
    expect(sessionsEntry).toMatchObject({ name: 'sessions', kind: 'directory', files: 1 });
    expect(sessionsEntry?.bytes).toBeGreaterThan(0);
  });

  it('gates app:exportDiagnostics to desktop owner, ignores caller path, and logs slow IPC calls', async () => {
    const userData = tmpDir('handler');
    const docsDir = tmpDir('docs');
    const logsDir = path.join(userData, 'logs');
    const diagnostics = new DiagnosticsLogger(logsDir, { run: 'run_ipc' });
    const chosenFile = path.join(docsDir, 'chosen-diagnostics.json');
    const showSaveDialog = vi.fn(async () => ({ canceled: false, filePath: chosenFile }));
    const bridge: DesktopBridge = {
      appVersion: () => '0.14.0-test',
      isPackaged: () => false,
      userDataPath: () => userData,
      documentsPath: () => docsDir,
      electronVersion: () => '44.0.0',
      openExternal: async () => undefined,
      openPath: async () => undefined,
      showItemInFolder: () => undefined,
      showOpenDialog: async () => ({ canceled: true, filePaths: [] }),
      showSaveDialog,
      notify: async () => undefined,
      toggleFullScreen: () => undefined,
      reload: () => undefined,
      toggleDevTools: () => undefined,
      zoom: () => null,
      edit: () => undefined
    };

    const sessionMeta: SessionMeta = {
      id: 's1',
      title: 'Test session',
      createdAt: 1,
      updatedAt: 1,
      config: { harness: 'pi', projectRoot: userData, permissionMode: 'ask' },
      cwd: userData,
      status: 'idle',
      harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
    };
    const registry = createHandlerRegistry({
      settings: new SettingsStore(userData),
      secrets: { has: () => false, get: async () => undefined, set: async () => undefined, clear: async () => undefined } as unknown as SecretStore,
      sessions: {
        list: () => [sessionMeta],
        get: (id: string) => (id === 's1' ? sessionMeta : undefined),
        create: async () => { throw new Error('unused'); },
        delete: async () => undefined,
        send: async () => new Promise((r) => setTimeout(r, 70))
      } as unknown as SessionManager,
      terminals: { list: () => [] } as unknown as TerminalManager,
      runtime: { availability: async () => ({ available: true }), install: async () => ({ ok: false, log: '' }), resolve: () => null } as unknown as RuntimeResolver,
      analytics: { summary: async () => ({ totals: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }, speed: null, days: [] }), noteHarnessVersion: () => undefined } as unknown as AnalyticsStore,
      search: { search: () => ({ available: true, results: [] }) } as unknown as SearchIndex,
      diagnostics,
      log: () => undefined,
      push: () => undefined,
      desktop: bridge
    });

    // Non-desktop actors are refused.
    await expect(registry.invoke('app:exportDiagnostics', undefined, 'user')).rejects.toThrow(/local desktop owner/);
    await expect(registry.invoke('app:exportDiagnostics', undefined, 'agent')).rejects.toThrow(/local desktop owner/);
    expect(showSaveDialog).not.toHaveBeenCalled();

    // Desktop owner exports only to the save-dialog path (any caller-provided path is ignored).
    const res = await registry.invoke('app:exportDiagnostics', { path: path.join(docsDir, 'hijack.json') }, 'desktop') as { path: string | null; bytes?: number };
    expect(res.path).toBe(chosenFile);
    expect(res.bytes).toBeGreaterThan(0);
    expect(fsSync.existsSync(chosenFile)).toBe(true);
    expect(fsSync.existsSync(path.join(docsDir, 'hijack.json'))).toBe(false);

    // Cancel returns { path: null } without writing.
    showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' });
    await expect(registry.invoke('app:exportDiagnostics', undefined, 'desktop')).resolves.toEqual({ path: null });

    // Slow IPC (>= 50ms) emits a structured `ipc.slow` event, and errors emit `ipc.error`.
    await registry.invoke('sessions:send', { id: 's1', text: 'hello' }, 'desktop');
    await expect(registry.invoke('sessions:send', { id: 'missing', text: 'secret sk-proj-abcdefghijklmnopqrstuvwxyz0123456789' }, 'desktop')).rejects.toThrow(/Session not found/);
    await diagnostics.close();

    const rawDiag = await fs.readFile(path.join(logsDir, 'diagnostics.jsonl'), 'utf8');
    expect(rawDiag).not.toContain('sk-proj-');
    const events = await readEvents(path.join(logsDir, 'diagnostics.jsonl'));
    expect(events.some((e) => e.subsystem === 'ipc' && e.event === 'diagnostics.exported' && e.ok === true)).toBe(true);
    expect(events.some((e) => e.subsystem === 'ipc' && e.event === 'ipc.slow' && e.meta?.channel === 'sessions:send' && (e.durationMs ?? 0) >= 50)).toBe(true);
    expect(events.some((e) => e.subsystem === 'ipc' && e.event === 'ipc.error' && e.meta?.channel === 'sessions:send' && e.ok === false)).toBe(true);
  });
});
