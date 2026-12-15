import { existsSync, promises as fs, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeAdapter } from '../src/main/harness/native';
import { detectShell, globTool, grepTool, readFileTool, runBash, MAX_OUTPUT } from '../src/main/harness/native/tools';
import type { StepParams, StepResult, NativeMessage } from '../src/main/harness/native/drivers';
import type { HarnessContext } from '../src/main/harness/types';
import { makeTestHarnessContext } from './support/harness-context';
import type { PermissionMode, SessionEvent, SessionMeta } from '../src/shared/types';
import { defaultSettings } from '../src/main/settings';
import { emptyUsage } from '../src/main/models/static-models';
import { which } from '../src/main/runtime';

/**
 * The real-engine search regression needs ripgrep on PATH, as the native grep tool finds it. CI
 * installs it; elsewhere fall back to the copy @cursor/sdk ships for this platform, so the test runs
 * without a PATH change. The app itself still resolves `rg` from PATH only.
 */
function ensureRipgrepOnPath(): void {
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const onPath = (process.env.PATH ?? '').split(path.delimiter).some((dir) => dir && existsSync(path.join(dir, exe)));
  if (onPath) return;
  try {
    const manifest = createRequire(import.meta.url).resolve(`@cursor/sdk-${process.platform}-${process.arch}/package.json`);
    const bin = path.join(path.dirname(manifest), 'bin');
    if (existsSync(path.join(bin, exe))) process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
  } catch {
    // No bundled copy for this platform: the assertion below names what is missing.
  }
}
ensureRipgrepOnPath();

const mocks = vi.hoisted(() => ({ fallback: false, failWorker: false, shell: 'default' as 'default' | 'powershell' | 'cmd', workerTerminated: vi.fn(), step: vi.fn<(p: StepParams) => Promise<StepResult>>() }));
const shellModes: Array<typeof mocks.shell> = process.platform === 'win32' ? ['default', 'powershell', 'cmd'] : ['default'];
vi.mock('node:worker_threads', async (original) => {
  const real = await original<typeof import('node:worker_threads')>();
  const { EventEmitter } = await import('node:events');
  return {
    ...real,
    Worker: function (...args: ConstructorParameters<typeof real.Worker>) {
      if (!mocks.failWorker) return new real.Worker(...args);
      const worker = Object.assign(new EventEmitter(), { terminate: async () => { mocks.workerTerminated(); return 1; }, postMessage: vi.fn() });
      queueMicrotask(() => worker.emit('error', new Error('injected worker initialization failure')));
      return worker;
    },
  };
});
vi.mock('../src/main/harness/native/drivers', () => ({ openaiStep: mocks.step, anthropicStep: mocks.step, isAnthropicProvider: () => false }));
vi.mock('../src/main/runtime', async (original) => {
  const real = await original<typeof import('../src/main/runtime')>();
  return { ...real, which: (name: string) => {
    if (name === 'rg' && mocks.fallback) return null;
    if (mocks.shell !== 'default' && name === 'bash') return null;
    if (mocks.shell !== 'default' && name === 'pwsh') return null;
    if (mocks.shell === 'cmd' && name === 'powershell') return null;
    return real.which(name);
  } };
});
let cwd: string;
const signal = () => new AbortController().signal;
// Long-form path: a Windows runner's TEMP is an 8.3 short path (RUNNER~1), which PowerShell expands
// in the child's working directory, so the recorded cwd would never match a short-form fixture.
beforeEach(async () => { cwd = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'native-tools-'))); mocks.fallback = false; mocks.failWorker = false; mocks.shell = 'default'; mocks.workerTerminated.mockClear(); mocks.step.mockReset(); });
// A cold Windows shell (PowerShell) can take well over 10 s to run a scripted turn on a loaded runner.
const TURN_TIMEOUT = process.platform === 'win32' ? 25_000 : 10_000;
/** Every adapter a test made, so cleanup can stop it before the workspace goes. */
const adapters = new Set<NativeAdapter>();
const track = (adapter: NativeAdapter) => (adapters.add(adapter), adapter);
/**
 * Disposes every adapter and waits until none is mid-turn: dispose only aborts, and the turn's shell
 * is gone once the turn settles. A live shell keeps `cwd` busy on Windows (EBUSY on removal).
 */
async function disposeAdapters(): Promise<void> {
  const live = [...adapters];
  adapters.clear();
  await Promise.all(live.map((adapter) => adapter.dispose()));
  await vi.waitFor(() => expect(live.filter((adapter) => adapter.busy)).toHaveLength(0), { timeout: TURN_TIMEOUT });
}
afterEach(async () => {
  await disposeAdapters();
  await fs.rm(cwd, { recursive: true, force: true });
});
const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
type Call = { id: string; name: string; args: Record<string, unknown> };
const call = (name: string, args: Record<string, unknown>, id = name): Call => ({ name, args, id });

function harness(mode: PermissionMode = 'full-auto', directory = cwd) {
  const settings = defaultSettings();
  settings.providers = [{ id: 'local', name: 'Local', kind: 'ollama', enabled: true, hasApiKey: false, models: [{ id: 'test', displayName: 'Test', provider: 'local' }] }];
  const meta = { id: 'native-s1', cwd: directory, usage: emptyUsage(), config: { harness: 'native', model: { provider: 'local', model: 'test' } }, harnessRef: {} } as SessionMeta;
  const events: SessionEvent[] = [];
  let saved: unknown = null;
  const approval = vi.fn<HarnessContext['requestApproval']>(async () => ({ optionId: 'allow' }));
  const ctx = makeTestHarnessContext({
    sessionId: 'test', session: () => meta, settings: () => settings, sessionDir: directory,
    permissionMode: () => mode, effort: () => undefined, getApiKey: async () => undefined,
    emit: (e: SessionEvent) => events.push(e), requestApproval: approval,
    updateRef: (p: object) => Object.assign(meta.harnessRef, p), updateMeta: (p: object) => Object.assign(meta, p),
    readJson: async <T>() => structuredClone(saved) as T | null, writeJson: async (_name: string, value: unknown) => { saved = structuredClone(value); },
    log: vi.fn(), mcpServers: async () => [], ownedMcpIds: () => [], runtime: {},
  });
  let adapter = track(new NativeAdapter(ctx));
  return {
    approval, events,
    async restart() { await adapter.dispose(); adapter = track(new NativeAdapter(ctx)); await adapter.start(); },
    /** Starts a scripted turn without waiting for it to finish. */
    async begin(calls: Call[]) {
      mocks.step.mockImplementationOnce(async () => ({ text: '', reasoning: '', toolCalls: calls, usage, stopReason: 'tool_calls' }));
      await adapter.send({ text: 'Run the scripted tools', mode: 'now' });
    },
    async run(calls: Call[], between?: () => Promise<void>) {
      let modelHistory: NativeMessage[] = [];
      mocks.step.mockImplementationOnce(async () => ({ text: '', reasoning: '', toolCalls: calls, usage, stopReason: 'tool_calls' }));
      mocks.step.mockImplementationOnce(async (p) => {
        modelHistory = structuredClone(p.history);
        await between?.();
        return { text: 'Done', reasoning: '', toolCalls: [], usage, stopReason: 'stop' };
      });
      const prior = events.filter((e) => e.type === 'item.upsert' && e.item.kind === 'turn').length;
      await adapter.send({ text: 'Run the scripted tools', mode: 'now' });
      await vi.waitFor(() => expect(events.filter((e) => e.type === 'item.upsert' && e.item.kind === 'turn')).toHaveLength(prior + 1), { timeout: TURN_TIMEOUT });
      expect(events.filter((e) => e.type === 'item.upsert' && e.item.kind === 'turn').at(-1)).toMatchObject({ item: { status: 'completed' } });
      expect(events.filter((e) => e.type === 'status').at(-1)).toMatchObject({ status: 'idle' });
      return modelHistory.filter((m): m is Extract<NativeMessage, { role: 'tool' }> => m.role === 'tool').slice(-calls.length);
    },
  };
}

/** Whether a process still exists (signal 0 only checks). */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe('native test cleanup', () => {
  it('stops a turn that is still running a shell, so the workspace can be removed', async ({ onTestFinished }) => {
    const workspace = cwd;
    const watchdog = 'fixture watchdog expired';
    // The child exits on its own if cancellation breaks, but that must not count as cleanup.
    await fs.writeFile(path.join(workspace, 'hold.cjs'), [
      `setTimeout(() => console.log(${JSON.stringify(watchdog)}), 10_000);`,
      "require('node:fs').writeFileSync('hold.pid', String(process.pid));",
    ].join('\n'));
    const h = harness();
    await h.restart();
    await h.begin([call('bash', { command: 'node hold.cjs', timeout_ms: TURN_TIMEOUT + 10_000 })]);
    const pid = await vi.waitFor(async () => {
      const raw = await fs.readFile(path.join(workspace, 'hold.pid'), 'utf8');
      expect(raw).toMatch(/^\d+$/);
      return Number(raw);
    }, { timeout: TURN_TIMEOUT });

    // Vitest runs this after the file's actual afterEach, even if that hook fails.
    onTestFinished(async () => {
      try {
        const turn = h.events.find((e) => e.type === 'item.upsert' && e.item.kind === 'turn');
        expect(turn, 'afterEach interrupts the live turn').toMatchObject({ item: { status: 'interrupted' } });
        const bash = h.events.findLast((e) => e.type === 'item.upsert' && e.item.kind === 'tool' && e.item.id === 'bash');
        expect(bash, 'afterEach stops the child before the watchdog').toMatchObject({ item: { output: expect.stringContaining('interrupted by user') } });
        expect(bash).not.toMatchObject({ item: { output: expect.stringContaining(watchdog) } });
        await vi.waitFor(() => expect(running(pid)).toBe(false), { timeout: 5_000 });
        expect(existsSync(workspace)).toBe(false);
      } finally {
        if (existsSync(workspace)) {
          // Failed-hook fallback only: wait out the independent watchdog before removing cwd.
          await vi.waitFor(() => expect(running(pid)).toBe(false), { timeout: TURN_TIMEOUT });
          await fs.rm(workspace, { recursive: true, force: true });
        }
      }
    });
    expect(running(pid)).toBe(true);
  });
});

describe('native real shell quoting', () => {
  const argument = 'literal & | < > ^ ( ) with spaces';

  async function fixture() {
    const project = path.join(cwd, 'project with spaces & (meta)');
    const script = path.join(project, 'output with spaces & (meta).cjs');
    await fs.mkdir(project);
    await fs.writeFile(script, [
      "const fs = require('node:fs');",
      "fs.appendFileSync('executions.jsonl', JSON.stringify({ script: __filename, cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n');",
      "fs.writeSync(1, 'STDOUT\\n');",
      "fs.writeSync(2, 'STDERR\\n');",
      'process.exitCode = Number(process.argv.at(-1));',
    ].join('\n'));
    return { project, script };
  }

  function expectCompletion(h: ReturnType<typeof harness>, result: Extract<NativeMessage, { role: 'tool' }>, code: number) {
    expect(result).toMatchObject({ toolCallId: 'bash', name: 'bash', isError: code !== 0 });
    expect(result.content.split(/\r?\n/).filter(Boolean).sort()).toEqual(['STDERR', 'STDOUT', `[exit code: ${code}]`]);
    expect(mocks.step).toHaveBeenCalledTimes(2);
    expect(mocks.step.mock.calls[1][0].history.filter((m) => m.role === 'tool')).toEqual([result]);
    const tools = h.events.flatMap((e) => e.type === 'item.upsert' && e.item.kind === 'tool' ? [e.item] : []);
    expect(tools.map((item) => item.status)).toEqual(['running', code === 0 ? 'done' : 'error']);
    expect(tools[1]).toMatchObject({ id: 'bash', output: result.content, exitCode: code });
    const streamed = h.events.flatMap((e) => e.type === 'item.delta' && e.id === 'bash' ? [e.outputDelta ?? ''] : []).join('');
    expect(streamed.split(/\r?\n/).filter(Boolean).sort()).toEqual(['STDERR', 'STDOUT']);
    const turns = h.events.flatMap((e) => e.type === 'item.upsert' && e.item.kind === 'turn' ? [e.item] : []);
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ status: 'completed', error: undefined });
    expect(h.events.flatMap((e) => e.type === 'status' ? [e.status] : [])).toEqual(['idle', 'running', 'idle']);
    expect(h.approval).not.toHaveBeenCalled();
  }

  it.each(shellModes.flatMap((shell) => ['absolute', 'relative'].flatMap((scriptPath) => [0, 7].map((exitCode) => ({ shell, scriptPath, exitCode })))))
  ('preserves quoted script paths, arguments and output ($shell shell, $scriptPath path, exit $exitCode)', async ({ shell, scriptPath, exitCode }) => {
    mocks.shell = shell;
    const name = detectShell().name;
    if (process.platform === 'win32') expect(name).toBe(shell === 'default' ? 'bash (Git Bash)' : shell === 'cmd' ? 'cmd.exe' : 'PowerShell');
    const { project, script } = await fixture();
    const target = scriptPath === 'absolute' ? script.replace(/\\/g, '/') : `./${path.basename(script)}`;
    const h = harness('full-auto', project);
    const [result] = await h.run([call('bash', { command: `node "${target}" "${argument}" ${exitCode}` })]);
    // PowerShell collapses a native child's nonzero exit status to 1, not its original code.
    expectCompletion(h, result, name === 'PowerShell' && exitCode !== 0 ? 1 : exitCode);
    const executions = (await fs.readFile(path.join(project, 'executions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(executions).toEqual([{ script, cwd: project, args: [argument, String(exitCode)] }]);
  });

  it.runIf(process.platform === 'win32').each([0, 7])('preserves cmd shell syntax around a quoted executable and redirected paths (exit %s)', async (exitCode) => {
    mocks.shell = 'cmd';
    expect(detectShell().name).toBe('cmd.exe');
    const { project, script } = await fixture();
    const command = `"${process.execPath}" "${script}" "${argument}" ${exitCode} > "stdout & (capture).txt" 2> "stderr & (capture).txt" & type "stdout & (capture).txt" | findstr /l STDOUT && type "stderr & (capture).txt" 1>&2 & exit /b ${exitCode}`;
    const h = harness('full-auto', project);
    const [result] = await h.run([call('bash', { command })]);
    expectCompletion(h, result, exitCode);
    expect(await fs.readFile(path.join(project, 'stdout & (capture).txt'), 'utf8')).toBe('STDOUT\n');
    expect(await fs.readFile(path.join(project, 'stderr & (capture).txt'), 'utf8')).toBe('STDERR\n');
    const executions = (await fs.readFile(path.join(project, 'executions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    expect(executions).toEqual([{ script, cwd: project, args: [argument, String(exitCode)] }]);
  });
});

describe('native model-visible mutation reliability', () => {
  it('hands each provider step the session id, for gateways that route or cache by conversation', async () => {
    const h = harness();
    await h.run([call('bash', { command: 'echo ok' })]);
    expect(mocks.step.mock.calls.at(-1)?.[0].sessionId).toBe('native-s1');
  });

  it('keeps valid Unicode when shell truncation cuts through astral characters', async () => {
    await fs.writeFile(path.join(cwd, 'unicode.cjs'), "require('node:fs').writeSync(1, 'a'.repeat(14999) + '\\u{1F600}' + 'b'.repeat(40000) + '\\u{1F600}' + 'z'.repeat(14999));");
    const result = await runBash(cwd, 'node unicode.cjs', 10_000, signal());
    expect(result.isError).toBe(false);
    // Round-tripping UTF-8 replaces unpaired surrogates, exposing a broken cut.
    expect(Buffer.from(result.output).toString('utf8')).toBe(result.output);
    expect(result.output).toContain('[40004 UTF-16 code units omitted; showing head and tail]');
    expect(result.output.startsWith('a'.repeat(14999) + '\n[')).toBe(true);
    expect(result.output).toContain('z'.repeat(14999) + '\n[exit code: 0]');
  });

  it.each(['write_file', 'edit_file'])('blocks unread and stale %s, re-read recovers and own mutations refresh the fingerprint', async (name) => {
    const file = path.join(cwd, 'file.txt');
    await fs.writeFile(file, 'original');
    const h = harness();
    const mutation = call(name, name === 'write_file' ? { path: 'file.txt', content: 'changed' } : { path: 'file.txt', old_string: 'original', new_string: 'changed' });
    let result = await h.run([mutation]);
    expect(result[0]).toMatchObject({ isError: true, content: expect.stringContaining('Read the complete file') });
    expect(await fs.readFile(file, 'utf8')).toBe('original');
    await h.run([call('read_file', { path: 'file.txt' })]);
    await fs.writeFile(file, 'external original');
    result = await h.run([mutation]);
    expect(result[0]).toMatchObject({ isError: true, content: expect.stringContaining('changed since it was read') });
    expect(await fs.readFile(file, 'utf8')).toBe('external original');
    result = await h.run([call('read_file', { path: 'file.txt' }), mutation]);
    expect(result[1].isError).toBe(false);
    const own = await h.run([call('edit_file', { path: 'file.txt', old_string: 'changed', new_string: 'final' })]);
    expect(own[0].isError).toBe(false);
    expect(await fs.readFile(file, 'utf8')).toBe(name === 'write_file' ? 'final' : 'external final');
  });

  it.each(['write_file', 'edit_file'])('blocks %s when a file changes while approval is pending, without altering the external bytes', async (name) => {
    const file = path.join(cwd, 'file.txt');
    await fs.writeFile(file, 'before');
    const h = harness('ask');
    await h.run([call('read_file', { path: 'file.txt' })]);
    h.approval.mockImplementationOnce(async () => { await fs.writeFile(file, 'external'); return { optionId: 'allow' }; });
    const result = await h.run([call(name, name === 'write_file' ? { path: 'file.txt', content: 'after' } : { path: 'file.txt', old_string: 'before', new_string: 'after' })]);
    expect(h.approval).toHaveBeenCalledTimes(1);
    expect(result[0]).toMatchObject({ isError: true, content: expect.stringContaining('changed since it was read') });
    expect(await fs.readFile(file, 'utf8')).toBe('external');
  });

  it('permits new files, forgets versions after restart, and does not authorize truncated or failed reads', async () => {
    const h = harness();
    const result = await h.run([call('write_file', { path: 'new.txt', content: 'one\ntwo' })]);
    expect(result[0].isError).toBe(false);
    await h.restart();
    for (const args of [{ path: 'new.txt', limit: 1 }, { path: 'new.txt', offset: 99 }]) {
      const res = await h.run([call('read_file', args), call('write_file', { path: 'new.txt', content: 'destroyed' })]);
      expect(res[1]).toMatchObject({ isError: true, content: expect.stringContaining('Read the complete file') });
      expect(await fs.readFile(path.join(cwd, 'new.txt'), 'utf8')).toBe('one\ntwo');
    }
    const recovered = await h.run([call('read_file', { path: 'new.txt' }), call('write_file', { path: 'new.txt', content: 'recovered' })]);
    expect(recovered[1].isError).toBe(false);
  });

  it('accumulates UTF-8 byte pages before authorizing an exact edit of a large file', async () => {
    const content = 'a' + '€'.repeat(70000) + 'TAIL';
    await fs.writeFile(path.join(cwd, 'long'), content);
    const h = harness();
    const mutation = call('edit_file', { path: 'long', old_string: 'TAIL', new_string: 'DONE' });
    const [page, blocked] = await h.run([call('read_file', { path: 'long' }), mutation]);
    expect(blocked.isError).toBe(true);
    expect(await fs.readFile(path.join(cwd, 'long'), 'utf8')).toBe(content);
    const byteOffset = Number(/byte_offset=(\d+)/.exec(page.content)?.[1]);
    expect(byteOffset).toBe(179998);
    expect(page.content).not.toContain('\ufffd');
    expect(page).not.toHaveProperty('readCoverage');
    const [last, edited] = await h.run([call('read_file', { path: 'long', byte_offset: byteOffset }), mutation]);
    expect(last.content).toContain('TAIL');
    expect(last.content).not.toContain('\ufffd');
    expect(edited.isError).toBe(false);
    expect(await fs.readFile(path.join(cwd, 'long'), 'utf8')).toBe(content.slice(0, -4) + 'DONE');
  });

  it('combines line-limited pages, but repeated or overlapping pages cannot fill unread gaps', async () => {
    const content = Array.from({ length: 6001 }, (_, i) => `line-${i}`).join('\n');
    await fs.writeFile(path.join(cwd, 'lines'), content);
    const h = harness();
    const mutation = call('write_file', { path: 'lines', content: 'replaced' });
    const [first] = await h.run([call('read_file', { path: 'lines', limit: 9000 })]);
    expect(first.content).toContain('offset=5001');
    expect(first.content).not.toContain('line-5000');
    const repeated = await h.run([call('read_file', { path: 'lines', offset: 2500, limit: 2000 }), mutation]);
    expect(repeated[1].isError).toBe(true);
    expect(await fs.readFile(path.join(cwd, 'lines'), 'utf8')).toBe(content);
    const last = await h.run([call('read_file', { path: 'lines', offset: 5001 }), mutation]);
    expect(last[1].isError).toBe(false);
    expect(await fs.readFile(path.join(cwd, 'lines'), 'utf8')).toBe('replaced');
  });

  it('never combines pages from different fingerprints and recovers by reading missing current pages', async () => {
    const content = 'x'.repeat(200000) + 'TAIL';
    await fs.writeFile(path.join(cwd, 'long'), content);
    const h = harness();
    await h.run([call('read_file', { path: 'long' })]);
    const changed = 'y' + content.slice(1);
    await fs.writeFile(path.join(cwd, 'long'), changed);
    const mutation = call('edit_file', { path: 'long', old_string: 'TAIL', new_string: 'DONE' });
    const partial = await h.run([call('read_file', { path: 'long', byte_offset: 180000 }), mutation]);
    expect(partial[1]).toMatchObject({ isError: true, content: expect.stringContaining('Read the complete file') });
    expect(await fs.readFile(path.join(cwd, 'long'), 'utf8')).toBe(changed);
    const complete = await h.run([call('read_file', { path: 'long' }), mutation]);
    expect(complete[1].isError).toBe(false);
    expect(await fs.readFile(path.join(cwd, 'long'), 'utf8')).toBe(changed.slice(0, -4) + 'DONE');
  });

  it('keeps exact bytes and removes temporary files after a failed commit, then recovers', async () => {
    const h = harness();
    await fs.writeFile(path.join(cwd, 'file.txt'), 'original');
    await h.run([call('read_file', { path: 'file.txt' })]);
    const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('injected rename failure'));
    try {
      const [failed] = await h.run([call('write_file', { path: 'file.txt', content: 'bad' })]);
      expect(failed).toMatchObject({ isError: true, content: expect.stringContaining('injected rename failure') });
      expect(await fs.readFile(path.join(cwd, 'file.txt'), 'utf8')).toBe('original');
      expect(await fs.readdir(cwd)).toEqual(['file.txt']);
      const [recovered] = await h.run([call('write_file', { path: 'file.txt', content: 'recovered' })]);
      expect(recovered.isError).toBe(false);
      expect(await fs.readFile(path.join(cwd, 'file.txt'), 'utf8')).toBe('recovered');
    } finally { rename.mockRestore(); }
  });

  it('does not authorize a byte-truncated read or overwrite binary/directory targets', async () => {
    const h = harness();
    const bytes = Buffer.from('€'.repeat(70000));
    await fs.writeFile(path.join(cwd, 'long'), bytes);
    await fs.writeFile(path.join(cwd, 'binary'), Buffer.from([0, 255, 1]));
    for (const target of ['long', 'binary', '.']) {
      const results = await h.run([call('read_file', { path: target }), call('write_file', { path: target, content: 'bad' })]);
      expect(results[1].isError).toBe(true);
    }
    expect(await fs.readFile(path.join(cwd, 'long'))).toEqual(bytes);
    expect(await fs.readFile(path.join(cwd, 'binary'))).toEqual(Buffer.from([0, 255, 1]));
    expect((await fs.stat(cwd)).isDirectory()).toBe(true);
  });

  it('blocks a scripted model write and shell call in Plan even if the model invents their names', async () => {
    const h = harness('plan');
    const results = await h.run([
      call('write_file', { path: 'written.txt', content: 'should not run' }),
      call('bash', { command: `node -e "require('fs').writeFileSync('shell.txt','should not run')"` })
    ]);
    expect(results.map((r) => r.isError)).toEqual([true, true]);
    expect(h.approval).not.toHaveBeenCalled();
    expect(await fs.readdir(cwd)).toEqual([]);
  });

  it('denied writes and dangerous commands never execute even when content has been read', async () => {
    const h = harness('ask');
    await fs.writeFile(path.join(cwd, 'file.txt'), 'untouched');
    await h.run([call('read_file', { path: 'file.txt' })]);
    h.approval.mockResolvedValue({ optionId: 'deny' });
    const results = await h.run([call('write_file', { path: 'file.txt', content: 'bad' }), call('bash', { command: 'git push --force' })]);
    expect(results.map((r) => r.isError)).toEqual([true, true]);
    expect(results.every((r) => r.content.includes('Declined'))).toBe(true);
    expect(await fs.readFile(path.join(cwd, 'file.txt'), 'utf8')).toBe('untouched');
    expect(h.approval).toHaveBeenCalledTimes(2);
  });

  it.each(['auto', 'accept-edits'] as const)('prompts for physical junction/symlink escapes in %s, including missing descendants', async (mode) => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'native-outside-'));
    try {
      await fs.writeFile(path.join(outside, 'existing'), 'untouched');
      await fs.symlink(outside, path.join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
      const h = harness(mode);
      h.approval.mockResolvedValue({ optionId: 'deny' });
      await h.run([call('read_file', { path: 'linked/existing' })]);
      const results = await h.run([
        call('write_file', { path: 'linked/existing', content: 'bad' }, 'overwrite'),
        call('edit_file', { path: 'linked/existing', old_string: 'untouched', new_string: 'bad' }, 'edit'),
        call('write_file', { path: 'linked/new/deep/file', content: 'bad' }, 'create'),
        call('write_file', { path: path.join(outside, 'direct'), content: 'bad' }, 'direct'),
      ]);
      expect(results.every((r) => r.isError && r.content.includes('Declined'))).toBe(true);
      expect(h.approval).toHaveBeenCalledTimes(4);
      expect(await fs.readFile(path.join(outside, 'existing'), 'utf8')).toBe('untouched');
      expect(await fs.readdir(outside)).toEqual(['existing']);
    } finally { await fs.rm(outside, { recursive: true, force: true }); }
  });

  it('prompts for dangling links and inaccessible ancestors instead of authorizing new files', async () => {
    await fs.symlink(path.join(cwd, 'missing'), path.join(cwd, 'dangling'), process.platform === 'win32' ? 'junction' : 'dir');
    const h = harness('auto');
    h.approval.mockResolvedValue({ optionId: 'deny' });
    const [dangling] = await h.run([call('write_file', { path: 'dangling/new/deep/file', content: 'bad' })]);
    expect(dangling).toMatchObject({ isError: true, content: expect.stringContaining('Declined') });
    const realLstat = fs.lstat.bind(fs);
    const lstat = vi.spyOn(fs, 'lstat').mockImplementation((...args) => {
      if (String(args[0]) === path.join(cwd, 'blocked')) return Promise.reject(Object.assign(new Error('access denied'), { code: 'EACCES' }));
      return realLstat(...args);
    });
    try {
      const [blocked] = await h.run([call('write_file', { path: 'blocked', content: 'bad' })]);
      expect(blocked).toMatchObject({ isError: true, content: expect.stringContaining('Declined') });
      expect(h.approval).toHaveBeenCalledTimes(2);
      expect(await fs.readdir(cwd)).toEqual(['dangling']);
    } finally { lstat.mockRestore(); }
  });

  it('preserves Full access semantics for writes through an outside junction', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'native-outside-'));
    try {
      await fs.symlink(outside, path.join(cwd, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
      const h = harness('full-auto');
      const [result] = await h.run([call('write_file', { path: 'linked/new/file', content: 'allowed' })]);
      expect(result.isError).toBe(false);
      expect(h.approval).not.toHaveBeenCalled();
      expect(await fs.readFile(path.join(outside, 'new/file'), 'utf8')).toBe('allowed');
    } finally { await fs.rm(outside, { recursive: true, force: true }); }
  });

  it.each(['auto', 'accept-edits'] as const)('still prompts for dangerous commands in %s', async (mode) => {
    const h = harness(mode);
    h.approval.mockResolvedValue({ optionId: 'deny' });
    const [result] = await h.run([call('bash', { command: 'git push --force' })]);
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining('Declined') });
    expect(h.approval).toHaveBeenCalledTimes(1);
  });

  it.each(shellModes)('returns the exit code and retained tail to the model and final transcript upsert (%s shell)', async (shell) => {
    mocks.shell = shell;
    if (shell === 'powershell') expect(detectShell().name).toBe('PowerShell');
    if (shell === 'cmd') expect(detectShell().name).toBe('cmd.exe');
    const script = path.join(cwd, 'output.cjs');
    await fs.writeFile(script, "require('node:fs').writeSync(1, 'HEAD' + 'x'.repeat(40000) + 'TAIL');");
    // Assert the shell's status: PowerShell normalizes a native program's exit 7 to 1.
    const command = `node output.cjs${detectShell().name === 'cmd.exe' ? ' & ' : '; '}exit 7`;
    const h = harness();
    const [result] = await h.run([call('bash', { command })]);
    expect(result).toMatchObject({ isError: true });
    expect(result.content).toContain('HEAD');
    expect(result.content).toContain('TAIL');
    expect(result.content).toContain('exit code: 7');
    expect(result.content).toContain('10008 UTF-16 code units omitted');
    expect(result.content.length).toBeLessThan(MAX_OUTPUT + 200);
    expect(h.events.filter((e) => e.type === 'item.upsert' && e.item.id === 'bash').at(-1)).toMatchObject({ item: { output: result.content, exitCode: 7, status: 'error' } });
  });
});

describe('native real file and subprocess boundaries', () => {
  it('validates ranges and reports cwd, EOF, binary and directory errors explicitly', async () => {
    await fs.writeFile(path.join(cwd, 'text'), 'one\ntwo');
    await fs.writeFile(path.join(cwd, 'binary'), Buffer.from([0, 1, 2]));
    for (const args of [{ path: 'missing' }, { path: '.', offset: 1 }, { path: 'binary' }, { path: 'text', offset: 0 }, { path: 'text', limit: 1.5 }, { path: 'text', offset: 4 }]) {
      const res = await readFileTool(cwd, args);
      expect(res.isError).toBe(true);
      expect(res.output).toContain(cwd);
      expect(res.fileVersion).toBeUndefined();
    }
    expect((await readFileTool(cwd, { path: 'text', offset: 4 })).output).toContain('beyond EOF (2 lines)');
  });

  it('provides exact UTF-8 byte continuation without granting a partial read fingerprint', async () => {
    await fs.writeFile(path.join(cwd, 'long'), '€'.repeat(70000) + 'THE_END');
    const first = await readFileTool(cwd, { path: 'long' });
    expect(first.output).toContain('byte_offset=180000');
    expect(first.output).not.toContain('\ufffd');
    expect(first.fileVersion).toBeUndefined();
    const rest = await readFileTool(cwd, { path: 'long', byte_offset: 180000 });
    expect(rest.output).toContain('THE_END');
    expect(rest.fileVersion).toBeUndefined();
    expect((await readFileTool(cwd, { path: 'long', byte_offset: 1 })).isError).toBe(true);
  });

  it('times out with explicit millisecond units and removes abort listeners', async () => {
    const script = path.join(cwd, 'wait.cjs');
    await fs.writeFile(script, 'setInterval(() => {}, 1000);');
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const result = await runBash(cwd, `node "${script.replace(/\\/g, '/')}"`, 1000, controller.signal);
    expect(result.isError).toBe(true);
    expect(result.output).toContain('timed out after 1000 ms (timeout_ms=1000)');
    expect(result.output).toContain('exit code:');
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  }, 15_000);

  it('cancels a running process and removes abort listeners', async () => {
    await fs.writeFile(path.join(cwd, 'cancel.cjs'), "console.log('READY'); setInterval(() => {}, 1000);");
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, 'removeEventListener');
    const result = await runBash(cwd, 'node cancel.cjs', 10_000, controller.signal, (text) => { if (text.includes('READY')) controller.abort(); });
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining('interrupted by user') });
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  }, 15_000);

  it('does not start a pre-aborted mutation and cleans listeners on spawn error', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runBash(cwd, 'node -e "require(\'fs\').writeFileSync(\'bad\',\'bad\')"', 1000, controller.signal);
    expect(result.output).toContain('not started');
    expect(await fs.readdir(cwd)).toEqual([]);
    const next = new AbortController();
    const remove = vi.spyOn(next.signal, 'removeEventListener');
    const error = await runBash(path.join(cwd, 'missing'), 'node -v', 1000, next.signal);
    expect(error).toMatchObject({ isError: true, exitCode: null, output: expect.stringContaining('Failed to start shell') });
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});

describe('native search honesty', () => {
  it.each([false, true])('smart-case and exact cap/overflow work with fallback=%s', async (fallback) => {
    if (!fallback) expect(which('rg'), 'ripgrep must be installed for the real-engine regression').toBeTruthy();
    mocks.fallback = fallback;
    await fs.writeFile(path.join(cwd, 'matches.txt'), 'needle\nNEEDLE\nNeedle\n');
    for (const pattern of ['needle', '\\S+']) {
      const exact = await grepTool(cwd, { pattern, max_results: 3 }, signal());
      expect(exact.isError).toBe(false);
      expect(exact.output).toContain('NEEDLE');
      expect(exact.output).not.toContain('Results truncated');
      const overflow = await grepTool(cwd, { pattern, max_results: 2 }, signal());
      expect(overflow.output).toContain('Results truncated: more than 2');
    }
    const sensitive = await grepTool(cwd, { pattern: 'Needle', max_results: 1 }, signal());
    expect(sensitive.output).toContain('Needle');
    expect(sensitive.output).not.toContain('NEEDLE');
    expect(sensitive.output).not.toContain('Results truncated');
    await fs.writeFile(path.join(cwd, 'matches.txt'), Array.from({ length: 60 }, () => 'needle').join('\n'));
    const many = await grepTool(cwd, { pattern: 'needle', max_results: 60 }, signal());
    expect(many.output.split('\n')).toHaveLength(60);
    expect(many.output).not.toContain('truncated');
  });

  it('reports and cleans up a worker initialization failure before the first match request', async () => {
    mocks.fallback = true;
    mocks.failWorker = true;
    await fs.writeFile(path.join(cwd, 'text'), 'needle');
    const result = await grepTool(cwd, { pattern: 'needle' }, signal());
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining('injected worker initialization failure') });
    expect(mocks.workerTerminated).toHaveBeenCalledTimes(1);
  });

  it('reports skipped oversized and ignored fallback inputs and bounds pathological regex execution', async () => {
    mocks.fallback = true;
    await fs.writeFile(path.join(cwd, 'huge'), 'x'.repeat(2_000_001));
    await fs.mkdir(path.join(cwd, 'node_modules'));
    const skipped = await grepTool(cwd, { pattern: 'needle' }, signal());
    expect(skipped.output).toContain('Skipped 2');
    await fs.writeFile(path.join(cwd, 'evil'), 'a'.repeat(100) + '!');
    const result = await grepTool(cwd, { pattern: '(a+)+$', path: 'evil' }, signal());
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining('regex timed out') });
  }, 10_000);

  it('glob detects max+1 rather than claiming truncation at exactly 2000', async () => {
    await Promise.all(Array.from({ length: 2000 }, (_, i) => fs.writeFile(path.join(cwd, `${i}.txt`), '')));
    const exact = await globTool(cwd, { pattern: '*.txt' });
    expect(exact.output.split('\n')).toHaveLength(2000);
    expect(exact.output).not.toContain('truncated');
    await fs.writeFile(path.join(cwd, 'extra.txt'), '');
    expect((await globTool(cwd, { pattern: '*.txt' })).output).toContain('Results truncated: more than 2000');
  }, 20_000);
});

describe('native context window tracking', () => {
  it('keeps existing contextTokens when a step omits usage and refreshes contextWindow on setModel', async () => {
    const settings = defaultSettings();
    settings.providers = [{
      id: 'local',
      name: 'Local',
      kind: 'ollama',
      enabled: true,
      hasApiKey: false,
      models: [
        { id: 'big', displayName: 'Big', provider: 'local', contextWindow: 128_000 },
        { id: 'small', displayName: 'Small', provider: 'local', contextWindow: 32_000 }
      ]
    }];
    const meta: SessionMeta = {
      id: 'native-ctx',
      title: 'Native context',
      createdAt: 0,
      updatedAt: 0,
      cwd,
      status: 'idle',
      config: { harness: 'native', projectRoot: cwd, permissionMode: 'full-auto', model: { provider: 'local', model: 'big' } },
      harnessRef: {},
      usage: emptyUsage()
    };
    const events: SessionEvent[] = [];
    const adapter = track(new NativeAdapter(makeTestHarnessContext({
      sessionId: meta.id,
      session: () => meta,
      settings: () => settings,
      sessionDir: cwd,
      permissionMode: () => 'full-auto',
      effort: () => undefined,
      getApiKey: async () => undefined,
      emit: (e: SessionEvent) => events.push(e),
      requestApproval: async () => ({ optionId: 'allow' }),
      updateRef: (p: object) => Object.assign(meta.harnessRef, p),
      updateMeta: (p: object) => Object.assign(meta, p),
      readJson: async () => null,
      writeJson: async () => undefined,
      log: vi.fn(),
      mcpServers: async () => [],
      ownedMcpIds: () => [],
      runtime: {}
    })));

    await adapter.start();
    // Turn 1 reports real prompt usage; turn 2 omits usage (all zeros).
    mocks.step.mockImplementationOnce(async () => ({
      text: 'First', reasoning: '', toolCalls: [],
      usage: { inputTokens: 12_000, outputTokens: 500, cacheReadTokens: 8_000, cacheWriteTokens: 0, reasoningTokens: 0 },
      stopReason: 'stop'
    }));
    await adapter.send({ text: 'one' });
    await vi.waitFor(() => expect(events.filter((e) => e.type === 'item.upsert' && e.item.kind === 'turn')).toHaveLength(1));
    const lastTotals = () => events.filter((e): e is Extract<SessionEvent, { type: 'usage' }> => e.type === 'usage').at(-1)?.totals;
    expect(lastTotals()).toMatchObject({ contextTokens: 20_500, contextWindow: 128_000 });

    mocks.step.mockImplementationOnce(async () => ({
      text: 'Second', reasoning: '', toolCalls: [],
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      stopReason: 'stop'
    }));
    await adapter.send({ text: 'two' });
    await vi.waitFor(() => expect(events.filter((e) => e.type === 'item.upsert' && e.item.kind === 'turn')).toHaveLength(2));
    // Omitted usage on step 2 must not wipe contextTokens back to 0.
    expect(lastTotals()).toMatchObject({ contextTokens: 20_500, contextWindow: 128_000 });

    // Switching models updates contextWindow immediately.
    await adapter.setModel({ provider: 'local', model: 'small' });
    expect(lastTotals()).toMatchObject({ contextTokens: 20_500, contextWindow: 32_000 });
    await adapter.dispose();
  });
});
