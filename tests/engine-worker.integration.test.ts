/** Opt-in plain-Node worker proof: requires an external Pi 1.8.0 SDK, not Electron or a provider account. */
import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Command, Frame } from '../src/engine-worker/protocol';

const sdk = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
const content = 'Written by the offline worker\n';

function launch(cwd: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [path.resolve('out/engine-worker/worker.mjs')], { cwd, env, stdio: 'pipe', windowsHide: true });
  const frames: Frame[] = [];
  const invalidLines: string[] = [];
  let stderr = '';
  let closed = false;
  const exit = new Promise<number | null>((resolve) => child.once('close', (code) => { closed = true; resolve(code); }));
  child.on('error', (error) => { stderr += error.message; });
  child.stdin.on('error', (error) => { stderr += error.message; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  createInterface({ input: child.stdout }).on('line', (line) => {
    try { frames.push(JSON.parse(line) as Frame); } catch { invalidLines.push(line); }
  });
  return {
    frames, invalidLines, stderr: () => stderr,
    send: (command: Command) => child.stdin.write(JSON.stringify(command) + '\n'),
    async wait<T extends Frame['type']>(type: T): Promise<Extract<Frame, { type: T }>> {
      const deadline = Date.now() + 15_000;
      do {
        const frame = frames.find((candidate): candidate is Extract<Frame, { type: T }> => candidate.type === type);
        if (frame) return frame;
        if (closed || frames.some((candidate) => candidate.type === 'fatal')) break;
        await delay(10);
      } while (Date.now() < deadline);
      throw new Error(`Worker did not emit ${type}\n${stderr}\n${JSON.stringify(frames.slice(-6))}`);
    },
    async close() {
      if (closed) return exit;
      child.stdin.end();
      const timeout = setTimeout(() => child.kill(), 4_000);
      try { return await exit; } finally { clearTimeout(timeout); }
    },
  };
}

describe.runIf(Boolean(sdk))('offline Pi SDK 1.8.0 engine worker', () => {
  beforeAll(async () => {
    await promisify(execFile)(process.execPath, ['scripts/build-engine-worker.mjs'], { timeout: 30_000 });
  }, 35_000);

  it.each(['allow_once', 'deny'] as const)('holds a real write for %s', async (outcome) => {
    if (!sdk) throw new Error('Set VOCS_CODE_PI_SDK_PACKAGE_DIR to the Pi SDK 1.8.0 package directory');
    const root = await mkdtemp(path.join(tmpdir(), 'vocs-engine-worker-'));
    const profile = path.join(root, 'profile');
    const workspace = path.join(root, 'workspace');
    const state = path.join(root, 'state');
    const extensions = path.join(profile, 'extensions');
    const file = path.join(workspace, 'notes.txt');
    let worker: ReturnType<typeof launch> | undefined;
    try {
      await Promise.all([extensions, workspace, state].map((dir) => mkdir(dir, { recursive: true })));
      await copyFile(path.resolve('tests/fixtures/pi-scripted-provider.mjs'), path.join(extensions, 'scripted.js'));
      await writeFile(path.join(profile, 'settings.json'), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
      worker = launch(workspace, {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: profile, USERPROFILE: profile,
        APPDATA: profile, LOCALAPPDATA: profile, TMPDIR: root, TEMP: root, TMP: root,
        PI_OFFLINE: '1', PI_TELEMETRY: '0',
      });
      worker.send({
        v: 1, type: 'start', attempt_id: 'r_01', session: { id: 's_01', kind: 'job', workspace, permission_mode: 'ask' },
        harness: { id: 'pi', runtime: 'sdk', model: { provider: 'vocs-offline', model: 'scripted' }, sdk: path.resolve(sdk), profile },
        paths: { resources: path.resolve('resources'), state }, native_ref: null,
      });
      expect(await worker.wait('ready')).toEqual({
        v: 1, type: 'ready', adapter: { id: 'pi', runtime: 'sdk' },
        versions: { worker: '0.1.0', node: process.versions.node, harness: '1.8.0' },
      });
      worker.send({ v: 1, type: 'turn', input: { text: JSON.stringify({ calls: [{ id: 'write-note', name: 'write', arguments: { path: file, content } }] }) } });
      const approval = await worker.wait('approval.requested');
      expect(approval.request).toMatchObject({ kind: 'file_change', toolName: 'write', toolItemId: 'write-note', input: { path: file } });
      await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
      expect(worker.frames.some((frame) => frame.type === 'turn.finished')).toBe(false);
      worker.send({ v: 1, type: 'approval.decision', handle: approval.handle, outcome });
      expect(await worker.wait('turn.finished')).toEqual({ v: 1, type: 'turn.finished', outcome: 'completed', reason: null });
      expect(await worker.close(), worker.stderr()).toBe(0);
      if (outcome === 'allow_once') expect(await readFile(file, 'utf8')).toBe(content);
      else await expect(readFile(file, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

      const ordered = worker.frames.flatMap((frame): string[] => {
        if (frame.type === 'approval.requested' || frame.type === 'ready' || frame.type === 'turn.finished') return [frame.type];
        if (frame.type !== 'event') return [];
        const event = frame.event;
        if (event.type === 'status') return [`status:${event.status}`];
        if (event.type !== 'item.upsert') return [];
        const { item } = event;
        if (item.kind === 'tool' && item.id === 'write-note') return [`write:${item.status}`];
        if (item.kind === 'assistant' && !item.streaming && item.text === 'COMPAT_OK') return ['assistant:COMPAT_OK'];
        if (item.kind === 'turn') return [`turn:${item.status}`];
        return [];
      });
      expect(ordered).toEqual([
        'status:idle', 'ready', 'status:running', 'status:running', 'write:running', 'approval.requested',
        ...(outcome === 'allow_once' ? ['write:running', 'write:done'] : ['write:declined']),
        'assistant:COMPAT_OK', 'turn:completed', 'status:idle', 'turn.finished',
      ]);
      expect(worker.frames.filter((frame) => frame.type === 'approval.requested' || frame.type === 'turn.finished')).toHaveLength(2);
      expect(worker.frames.some((frame) => frame.type === 'native_ref' && Object.hasOwn(frame.ref, 'piSessionFile'))).toBe(true);
      expect(worker.frames.every((frame) => frame.v === 1 && Object.keys(frame)[0] === 'v' && Object.keys(frame)[1] === 'type')).toBe(true);
      expect(worker.invalidLines).toEqual([]);
    } finally {
      await worker?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 35_000);
});
