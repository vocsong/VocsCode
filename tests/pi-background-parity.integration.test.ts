/** Opt-in, non-Electron parity: set VOCS_CODE_PI_SDK_PACKAGE_DIR to an installed Pi package. */
import { PI_SDK_COMPATIBLE_VERSION } from '../resources/pi/sdk-version.mjs';
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { PiSdkRequest } from '../src/main/pi/sdk-runtime';
import { LineSplitter } from '../src/main/util/async';
import { parseRunFile } from '../src/shared/subagents';
import type { ScriptedCall } from './pi-offline-runner';

const packageDir = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
const resources = path.resolve(process.env.VOCS_CODE_PI_SDK_RESOURCES_DIR ?? 'resources', 'pi');
const model = { provider: 'vocs-offline', model: 'scripted' };
const fixtureText = 'offline child wrote this';
const completionMs = 10;

interface Frame {
  type: string;
  id?: string;
  method?: string;
  title?: string;
  message?: unknown;
  result?: unknown;
  success?: boolean;
  error?: string;
  data?: { messages?: { role: string; customType?: string }[] };
}

// Small local copy of the JSONL client from pi-sdk-worker.test.ts; it drives both real processes.
function rpc(args: string[], cwd: string, env: NodeJS.ProcessEnv, runtime: string) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: 'pipe', windowsHide: true });
  const frames: Frame[] = [];
  const badLines: string[] = [];
  let stderr = '';
  let closed = false;
  let nextId = 0;
  const exit = new Promise<number | null>((resolve) => child.once('close', (code) => { closed = true; resolve(code); }));
  child.on('error', (error) => { stderr += error.message; });
  child.stdin.on('error', (error) => { stderr += error.message; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const splitter = new LineSplitter((line) => {
    try { frames.push(JSON.parse(line) as Frame); } catch { badLines.push(line); }
  });
  child.stdout.on('data', (chunk: Buffer) => splitter.push(chunk));
  const send = (frame: object) => child.stdin.write(JSON.stringify(frame) + '\n');
  const wait = async (match: (frame: Frame) => boolean, label: string, from = 0) => {
    const deadline = Date.now() + 5_000;
    while (!closed && Date.now() < deadline) {
      const found = frames.slice(from).find(match);
      if (found) return found;
      await delay(15);
    }
    throw new Error(`${runtime}: ${closed ? 'exited' : 'timed out'} waiting for ${label}\n${stderr}\n${JSON.stringify(frames.slice(-5))}`);
  };
  return {
    frames, badLines, send, wait,
    async request(type: string, fields: object = {}) {
      const id = `r${++nextId}`;
      send({ type, id, ...fields });
      const response = await wait((frame) => frame.type === 'response' && frame.id === id, type);
      expect(response.success, `${runtime}: ${response.error ?? type}`).toBe(true);
      return response.data;
    },
    async close() {
      if (closed) return exit;
      child.stdin.end();
      const backstop = setTimeout(() => child.kill('SIGKILL'), 2_000);
      try { return await exit; } finally { clearTimeout(backstop); }
    },
  };
}

function notices(frames: Frame[]) {
  const prefix = 'VCODE_SUBAGENT::';
  return frames.flatMap((frame) => frame.type === 'extension_ui_request' && frame.method === 'notify' &&
    typeof frame.message === 'string' && frame.message.startsWith(prefix)
    ? [JSON.parse(frame.message.slice(prefix.length)) as { kind: string }]
    : []);
}

it.runIf(Boolean(packageDir))('settles the parent before the background child, then records and wakes once in both Pi runtimes', async () => {
  if (!packageDir) throw new Error(`Set VOCS_CODE_PI_SDK_PACKAGE_DIR to the installed Pi ${PI_SDK_COMPATIBLE_VERSION} package.`);
  const installed = path.resolve(packageDir);
  const manifest = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8')) as { bin: { pi: string }; version: string };
  expect(manifest.version).toBe(PI_SDK_COMPATIBLE_VERSION);
  const extensionPaths = ['tools', 'subagents'].map((name) => path.join(resources, `vocs-code-${name}.ts`));
  const approvalPrefix = 'VCODE_APPROVAL::';

  for (const runtime of ['Pi CLI (RPC)', 'Pi SDK']) {
    const root = await mkdtemp(path.join(tmpdir(), 'vocs-pi-background-'));
    const cwd = path.join(root, 'project');
    const home = path.join(root, 'home');
    const profile = path.join(root, 'profile');
    const extensionDir = path.join(profile, 'extensions');
    const sessionDir = path.join(root, 'sessions');
    const runDir = path.join(root, 'subagents');
    const file = path.join(cwd, 'child.txt');
    let session: ReturnType<typeof rpc> | undefined;
    try {
      await Promise.all([cwd, home, extensionDir, sessionDir].map((dir) => mkdir(dir, { recursive: true })));
      // Pi discovers the shared scripted provider when it has a .js extension.
      await copyFile(path.resolve('tests/fixtures/pi-scripted-provider.mjs'), path.join(extensionDir, 'scripted.js'));
      await writeFile(path.join(profile, 'settings.json'), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
      const env = {
        // Allowlist: no provider credentials, user profiles, proxies or Node preloads are inherited.
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
        APPDATA: home, LOCALAPPDATA: home, TMPDIR: root, TMP: root, TEMP: root,
        PI_CODING_AGENT_DIR: profile, PI_OFFLINE: '1', PI_TELEMETRY: '0',
        VOCS_CODE_PI_NONCE: 'offline-background-parity', VOCS_CODE_PERMISSION_MODE: 'ask', VOCS_CODE_PROJECT_ROOT: cwd,
        VOCS_CODE_SUBAGENT_DIR: runDir, VOCS_CODE_SUBAGENT_COMPLETION_MS: String(completionMs),
      };
      const sdkRequest: PiSdkRequest = { mode: 'session', sessionDir, model, extensionPaths };
      const args = runtime === 'Pi CLI (RPC)'
        ? [path.join(installed, manifest.bin.pi), '--mode', 'rpc', '--offline', '--session-dir', sessionDir,
          '--provider', model.provider, '--model', model.model, '--thinking', 'off',
          ...[path.join(resources, 'vocs-code-approvals.ts'), ...extensionPaths].flatMap((ext) => ['-e', ext])]
        : [path.join(resources, 'sdk-worker.mjs'), installed, JSON.stringify(sdkRequest)];
      session = rpc(args, cwd, env, runtime);
      expect(await session.request('get_state'), runtime).toMatchObject({ model: { provider: model.provider, id: model.model } });
      const description = 'Write a fixture file in the background';
      const prompt = (call: ScriptedCall) => JSON.stringify({ calls: [call] });
      await session.request('prompt', { message: prompt({ id: 'delegate', name: 'subagent', arguments: {
        description, background: true, type: 'general-purpose',
        prompt: prompt({ id: 'child-write', name: 'write', arguments: { path: file, content: fixtureText } }),
      } }) });

      // Hold the real child at its approval dialog rather than assuming a timing gap.
      const approval = await session.wait((frame) => frame.type === 'extension_ui_request' && frame.method === 'select' &&
        frame.title?.startsWith(approvalPrefix) === true, 'child write approval');
      if (!approval.id || !approval.title) throw new Error(`${runtime}: missing approval ID or title`);
      const payload = JSON.parse(approval.title.slice(approvalPrefix.length)) as { runId: string };
      expect(payload, runtime).toMatchObject({ runId: expect.stringMatching(/^agent_[a-f0-9]{8}$/), tool: 'write', input: { path: file } });
      const { runId } = payload;
      await session.wait((frame) => frame.type === 'agent_settled', 'initial parent settlement');
      const runFile = path.join(runDir, `${runId}.jsonl`);
      expect(await session.request('get_state'), runtime).toMatchObject({ isStreaming: false, pendingMessageCount: 0 });
      expect(session.frames.filter((frame) => frame.type === 'tool_execution_end'), runtime).toMatchObject([
        { toolName: 'subagent', isError: false, result: { details: { runId, mode: 'background', status: 'running' } } },
      ]);
      expect(parseRunFile(await readFile(runFile, 'utf8')), runtime).toMatchObject({ status: 'running' });
      await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      const afterParent = session.frames.length;
      session.send({ type: 'extension_ui_response', id: approval.id, value: 'Allow once' });
      await session.wait((frame) => frame.type === 'agent_settled', 'automatic parent settlement', afterParent);
      // A bounded quiet window covers repeated delivery on the test's configured debounce.
      await delay(completionMs * 10);
      expect(await session.request('get_state'), runtime).toMatchObject({ isStreaming: false, pendingMessageCount: 0 });
      const messages = (await session.request('get_messages'))?.messages ?? [];
      expect(await session.close(), runtime).toBe(0);

      expect(await readFile(file, 'utf8'), runtime).toBe(fixtureText);
      expect(await readdir(runDir), runtime).toEqual([`${runId}.jsonl`]);
      const records = await readFile(runFile, 'utf8');
      expect(parseRunFile(records), runtime).toMatchObject({
        meta: { runId, mode: 'background', agent: 'general-purpose', description }, status: 'completed',
        totals: { turns: 2, toolUses: 1 },
        items: expect.arrayContaining([expect.objectContaining({ id: 'child-write', kind: 'tool', name: 'write', status: 'done' })]),
      });
      expect(records.trim().split('\n').map((line) => JSON.parse(line) as { t: string }).filter((row) => row.t === 'end'), runtime)
        .toMatchObject([{ status: 'completed' }]);
      expect(notices(session.frames).filter((notice) => ['start', 'end', 'wakeup'].includes(notice.kind)), runtime).toMatchObject([
        { kind: 'start', runId, mode: 'background' }, { kind: 'end', runId, status: 'completed', output: 'COMPAT_OK' },
        { kind: 'wakeup', pending: true, count: 1 }, { kind: 'wakeup', pending: false },
      ]);
      expect(session.frames.map((frame) => frame.type).filter((type) => ['agent_start', 'agent_end', 'agent_settled'].includes(type)), runtime)
        .toEqual(['agent_start', 'agent_end', 'agent_settled', 'agent_start', 'agent_end', 'agent_settled']);
      const reply = { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'COMPAT_OK' }] };
      expect(messages.filter((message) => message.role !== 'system'), runtime).toMatchObject([
        { role: 'user' }, { role: 'assistant', stopReason: 'toolUse' }, { role: 'toolResult' }, reply,
        { role: 'custom', customType: 'vocs-code-subagent-done', details: { runs: [{ runId, status: 'completed' }] },
          content: expect.stringContaining('COMPAT_OK') },
        reply,
      ]);
      expect(session.frames.filter((frame) => frame.type === 'extension_error'), runtime).toEqual([]);
      expect(session.badLines, runtime).toEqual([]);
    } finally {
      await session?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}, 30_000);
