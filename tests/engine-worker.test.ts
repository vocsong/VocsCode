import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate as tick } from 'node:timers/promises';
import { expect, it } from 'vitest';
import type { HarnessAdapter } from '../src/main/harness/types';
import { runWorker } from '../src/engine-worker/host';
import { prepareOfflineProfile, safeStartupMessage, scrubWorkerEnvironment } from '../src/engine-worker/offline-profile';
import { MAX_LINE_BYTES, parseCommand, serializeFrame } from '../src/engine-worker/protocol';
import type { Frame, Output } from '../src/engine-worker/protocol';

const JOB = String.raw`{"v":1,"type":"start","session":{"id":"s_01","kind":"job","workspace":"C:\\work\\fixture","permission_mode":"ask"},"harness":{"id":"pi","runtime":"sdk","model":{"provider":"vocs-offline","model":"scripted"},"sdk":"C:\\pi\\node_modules\\@earendil-works\\pi-coding-agent","profile":"C:\\state\\pi-profile"},"paths":{"resources":"C:\\engine\\resources","state":"C:\\state\\s_01"},"native_ref":null}`;
const BOT = '{"v":1,"type":"start","session":{"id":"s_02","kind":"bot","workspace":null,"permission_mode":"ask"},"harness":{"id":"pi","runtime":"sdk","model":{"provider":"vocs-offline","model":"scripted"},"sdk":"/opt/pi/pi-coding-agent","profile":"/state/pi-profile"},"paths":{"resources":"/opt/engine/resources","state":"/state/s_02"},"native_ref":{"piSessionFile":"/state/s_02/sessions/a.jsonl"}}';
const TURN = '{"v":1,"type":"turn","attempt_id":"r_02","input":{"text":"Run the offline fixture"}}';
const ALLOW = '{"v":1,"type":"approval.decision","handle":"wa_1","outcome":"allow_once"}';
const DENY = '{"v":1,"type":"approval.decision","handle":"wa_2","outcome":"deny"}';
const STOP = '{"v":1,"type":"stop"}';

it('admits Claude text-only jobs but not bots, profile handoffs or alternate routes', () => {
  const job = JOB.replace('"pi"', '"claude-code"').replace('"vocs-offline"', '"claude-code"');
  expect(parseCommand(job)).toMatchObject({ harness: { id: 'claude-code' } });
  for (const line of [BOT.replace('"pi"', '"claude-code"'), job.replace('"native_ref":null', '"native_ref":{}'),
    job.replace('"sdk"', '"cli"'), job.replace('"provider":"claude-code"', '"provider":"gateway"')]) {
    expect(() => parseCommand(line)).toThrow();
  }
});

it('accepts all engine-to-worker golden lines', () => {
  for (const line of [JOB, BOT, TURN, ALLOW, DENY, STOP]) expect(JSON.stringify(parseCommand(line))).toBe(line);
});

it.each([
  ['unknown key', '{"v":1,"type":"stop","other":42}', 'INVALID_MESSAGE'],
  ['unknown nested key', TURN.replace('fixture"', 'fixture","other":42'), 'INVALID_MESSAGE'],
  ['missing key', JOB.replace(',"native_ref":null', ''), 'INVALID_MESSAGE'],
  ['wrong version', '{"v":2,"type":"stop"}', 'UNSUPPORTED_PROTOCOL'],
  ['unknown type', '{"v":1,"type":"nope"}', 'INVALID_MESSAGE'],
  ['wrong type', '{"v":1,"type":"turn","attempt_id":"r_02","input":{"text":5}}', 'INVALID_MESSAGE'],
  ['v not first', '{"type":"stop","v":1}', 'INVALID_MESSAGE'],
  ['type not second', '{"v":1,"handle":"wa_1","type":"approval.decision","outcome":"allow_once"}', 'INVALID_MESSAGE'],
  ['missing v', '{"type":"stop"}', 'INVALID_MESSAGE'],
  ['non-ask mode', JOB.replace('"ask"', '"auto"'), 'INVALID_MESSAGE'],
  ['job with null workspace', JOB.replace(/"workspace":"[^"]+"/, '"workspace":null'), 'INVALID_MESSAGE'],
  ['bot with a workspace', BOT.replace('"workspace":null', '"workspace":"/state"'), 'INVALID_MESSAGE'],
  ['empty input', TURN.replace('Run the offline fixture', ''), 'INVALID_MESSAGE'],
  ['non-object native ref', JOB.replace('"native_ref":null', '"native_ref":[]'), 'INVALID_MESSAGE'],
])('rejects %s', (_label, line, code) => {
  expect(() => parseCommand(line)).toThrow(expect.objectContaining({ code }));
});

it('serializes all worker-to-engine golden lines verbatim', () => {
  const adapter = { id: 'pi', runtime: 'sdk' } as const;
  const versions = { worker: '0.1.0', node: '22.23.5' };
  const cases: [Output, string][] = [
    [{ type: 'ready', adapter, versions: { ...versions, harness: '1.8.0' } }, '{"v":1,"type":"ready","adapter":{"id":"pi","runtime":"sdk"},"versions":{"worker":"0.1.0","node":"22.23.5","harness":"1.8.0"}}'],
    [{ type: 'ready', adapter, versions: { ...versions, harness: null } }, '{"v":1,"type":"ready","adapter":{"id":"pi","runtime":"sdk"},"versions":{"worker":"0.1.0","node":"22.23.5","harness":null}}'],
    [{ type: 'event', event: { type: 'status', status: 'running' } }, '{"v":1,"type":"event","event":{"type":"status","status":"running"}}'],
    [{ type: 'approval.requested', handle: 'wa_1', request: { kind: 'file_change', title: 'Write notes.txt', toolName: 'write' } }, '{"v":1,"type":"approval.requested","handle":"wa_1","request":{"kind":"file_change","title":"Write notes.txt","toolName":"write"}}'],
    [{ type: 'native_ref', ref: { piSessionFile: '/state/s_02/sessions/a.jsonl' } }, '{"v":1,"type":"native_ref","ref":{"piSessionFile":"/state/s_02/sessions/a.jsonl"}}'],
    [{ type: 'turn.finished', attempt_id: 'r_02', outcome: 'completed', reason: null }, '{"v":1,"type":"turn.finished","attempt_id":"r_02","outcome":"completed","reason":null}'],
    [{ type: 'turn.finished', attempt_id: 'r_02', outcome: 'failed', reason: 'adapter reported an error' }, '{"v":1,"type":"turn.finished","attempt_id":"r_02","outcome":"failed","reason":"adapter reported an error"}'],
    [{ type: 'turn.finished', attempt_id: 'r_02', outcome: 'cancelled', reason: 'stop requested' }, '{"v":1,"type":"turn.finished","attempt_id":"r_02","outcome":"cancelled","reason":"stop requested"}'],
    [{ type: 'fatal', code: 'INVALID_MESSAGE', message: 'unknown type: nope' }, '{"v":1,"type":"fatal","code":"INVALID_MESSAGE","message":"unknown type: nope"}'],
  ];
  for (const [frame, golden] of cases) expect(serializeFrame(frame)).toBe(golden + '\n');
});

it('keeps only allowlisted environment names, including Windows casing', () => {
  const env = { Path: 'fixture-path', SystemRoot: 'fixture-system', TEMP: 'fixture-temp', HOME: 'owner-home',
    OPENAI_API_KEY: 'fake-key', PI_OFFLINE: '0', NODE_OPTIONS: '--fixture', VOCS_MARKER: 'fake-marker' };
  scrubWorkerEnvironment(env);
  expect(env).toEqual({ Path: 'fixture-path', SystemRoot: 'fixture-system', TEMP: 'fixture-temp' });
});

it('configures the isolated profile and refuses an existing auth store', () => {
  const profile = mkdtempSync(path.join(tmpdir(), 'vocs-worker-profile-'));
  try {
    const env = {};
    prepareOfflineProfile(env, profile);
    expect(env).toMatchObject({ HOME: profile, USERPROFILE: profile, PI_CODING_AGENT_DIR: profile, PI_OFFLINE: '1', PI_TELEMETRY: '0' });
    writeFileSync(path.join(profile, 'auth.json'), 'fixture');
    const untouched = {};
    expect(() => prepareOfflineProfile(untouched, profile)).toThrow('Offline Pi requires a fresh profile without an auth store.');
    expect(untouched).toEqual({});
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
});

it('only forwards host-owned or exactly allowlisted startup diagnostics', () => {
  const modelError = 'The selected Pi model is unavailable under its provider. Check Pi sign-in or choose another model.';
  const fallback = 'Pi SDK adapter failed to start. Check the SDK, profile, resources and workspace paths.';
  expect(safeStartupMessage(new Error(modelError))).toBe(modelError);
  expect(safeStartupMessage(new Error('Offline Pi requires a fresh profile without an auth store.')))
    .toBe('Offline Pi requires a fresh profile without an auth store.');
  expect(safeStartupMessage(new Error(`fake-secret\n${modelError}`))).toBe(fallback);
  expect(safeStartupMessage(new Error('Incompatible Pi runtime: fake-secret'))).toBe('Pi did not confirm the required Vocs Code extensions.');
  expect(safeStartupMessage('fake-secret')).toBe(fallback);
});

// Use native paths to exercise the host; the golden lines separately test portable syntax.
const native = (line: string) => JSON.stringify(JSON.parse(line, (_key, value: unknown) => {
  if (typeof value !== 'string' || (!path.posix.isAbsolute(value) && !path.win32.isAbsolute(value))) return value;
  return path.resolve('offline-worker-fixture', path.win32.basename(value));
}));

it('leaves an interrupted Claude transport without a fabricated terminal result', async () => {
  const worker = fakeWorker({ lostChat: true });
  worker.send(native(JOB.replace('"pi"', '"claude-code"').replace('"vocs-offline"', '"claude-code"')));
  await worker.wait('ready');
  worker.send(TURN);
  expect(await worker.exited).toBe(1);
  expect(worker.disposed()).toBe(true);
  expect(worker.frames.map(frame => frame.type)).not.toContain('turn.finished');
});

function fakeWorker({ holdTurn = false, holdStartup = false, question = false, lostChat = false } = {}) {
  const input = new PassThrough();
  const startupGate = Promise.withResolvers<void>();
  const frames: Frame[] = [];
  const decisions: string[] = [];
  let disposed = false;
  let interrupts = 0;
  let started = false;
  let settleExternally = () => {};
  const exited = runWorker(input, (line) => frames.push(JSON.parse(line) as Frame), (ctx) => {
    const finish = () => {
      ctx.emit({ type: 'item.upsert', item: { kind: 'turn', id: 't', ts: 0, status: interrupts ? 'interrupted' : 'completed' } });
      ctx.emit({ type: 'status', status: 'idle' });
      ctx.emit({ type: 'status', status: 'idle' });
    };
    settleExternally = finish;
    const adapter: HarnessAdapter = {
      id: lostChat ? 'claude' : 'pi', busy: false,
      start: async () => {
        started = true;
        if (holdStartup) await startupGate.promise;
        if (!lostChat) ctx.updateRef({ piSessionFile: '/mock/session.jsonl' });
      },
      send: async () => {
        ctx.emit({ type: 'status', status: 'running' });
        if (lostChat) return ctx.emit({ type: 'status', status: 'error' });
        void ctx.requestApproval({ kind: question ? 'question' : 'file_change', title: 'Fixture approval', options: [] }).then((decision) => {
          decisions.push(decision.optionId);
          if (!holdTurn) finish();
        });
      },
      interrupt: async () => { interrupts++; },
      dispose: async () => { disposed = true; startupGate.resolve(); },
      setModel: async () => {}, setPermissionMode: async () => {}, setEffort: async () => {},
    };
    return { adapter, harnessVersion: null };
  });
  const wait = async <T extends Frame['type']>(type: T) => {
    const find = () => frames.find((frame): frame is Extract<Frame, { type: T }> => frame.type === type);
    await expect.poll(find).toBeDefined();
    const frame = find();
    if (!frame) throw new Error(`Missing ${type}`);
    return frame;
  };
  const send = (line: string) => input.write(line + '\n');
  return { input, send, wait, exited, frames, decisions, disposed: () => disposed,
    interrupts: () => interrupts, started: () => started, settle: () => settleExternally(), ready: startupGate.resolve };
}

it.each([[ALLOW, 'wa_1', 'allow'], [DENY, 'wa_2', 'deny']] as const)('resolves a job approval: %s', async (line, oldHandle, result) => {
  const worker = fakeWorker();
  worker.send(native(JOB));
  await worker.wait('ready');
  worker.send(TURN);
  const { handle } = await worker.wait('approval.requested');
  expect(worker.decisions).toEqual([]);
  worker.send(line.replace(oldHandle, handle));
  expect(await worker.wait('turn.finished')).toMatchObject({ outcome: 'completed', reason: null });
  worker.input.end();
  expect(await worker.exited).toBe(0);
  expect(worker.decisions).toEqual([result]);
  expect(worker.frames.filter((frame) => frame.type === 'turn.finished')).toHaveLength(1);
  expect(worker.disposed()).toBe(true);
});

it.each(['unknown', 'duplicate'])('fails for an %s approval handle while the turn is running', async (kind) => {
  const worker = fakeWorker({ holdTurn: true });
  worker.send(native(JOB));
  await worker.wait('ready');
  worker.send(TURN);
  const { handle } = await worker.wait('approval.requested');
  if (kind === 'duplicate') {
    worker.send(ALLOW.replace('wa_1', handle));
    await expect.poll(() => worker.decisions).toEqual(['allow']);
  }
  expect(worker.frames.some((frame) => frame.type === 'turn.finished')).toBe(false);
  worker.send(ALLOW.replace('wa_1', kind === 'duplicate' ? handle : 'unknown'));
  try {
    expect(await worker.wait('fatal')).toMatchObject({ code: 'INVALID_MESSAGE' });
    expect(await worker.exited).toBe(1);
    expect(worker.disposed()).toBe(true);
  } finally {
    worker.input.end();
    await worker.exited;
  }
});

it.each([['a bot approval', BOT], ['a question or input dialog', JOB]])('silently denies %s', async (_label, start) => {
  const worker = fakeWorker({ question: start === JOB, holdTurn: true });
  worker.send(native(start));
  try {
    await worker.wait('ready');
    const before = worker.frames.length;
    worker.send(TURN);
    await expect.poll(() => worker.decisions).toEqual(['deny']);
    expect(worker.frames.slice(before)).toEqual([{ v: 1, type: 'event', event: { type: 'status', status: 'running' } }]);
    worker.settle();
    await worker.wait('turn.finished');
  } finally {
    worker.input.end();
    expect(await worker.exited).toBe(0);
  }
});

it.each(['stop first', 'decision first'])('handles %s identically across stdin chunk boundaries', async (order) => {
  async function scenario(split: boolean) {
    const worker = fakeWorker({ holdTurn: true });
    try {
      worker.send(native(JOB));
      await worker.wait('ready');
      worker.send(TURN);
      const { handle } = await worker.wait('approval.requested');
      const decision = ALLOW.replace('wa_1', handle);
      const lines = order === 'stop first' ? [STOP, decision] : [decision, STOP];
      if (split) {
        for (const line of lines) { worker.send(line); await tick(); }
      } else {
        worker.send(lines.join('\n'));
      }
      await tick();
      expect(worker.interrupts()).toBe(1);
      expect(worker.decisions).toEqual([order === 'stop first' ? 'deny' : 'allow']);
      expect(worker.frames.some((frame) => frame.type === 'fatal' || frame.type === 'turn.finished')).toBe(false);
      worker.settle();
      expect(await worker.wait('turn.finished')).toMatchObject({ outcome: 'cancelled' });
      return worker.frames;
    } finally {
      worker.input.end();
      expect(await worker.exited).toBe(0);
    }
  }
  expect(await scenario(false)).toEqual(await scenario(true));
});

it('withdraws a pending handle on natural settlement and echoes each attempt on the same worker', async () => {
  const worker = fakeWorker({ holdTurn: true });
  worker.send(native(JOB));
  await worker.wait('ready');
  worker.send(TURN);
  const { handle } = await worker.wait('approval.requested');
  worker.settle();
  await worker.wait('turn.finished');
  await expect.poll(() => worker.decisions).toEqual(['deny']);
  const before = worker.frames.length;
  worker.send(ALLOW.replace('wa_1', handle));
  await tick();
  expect(worker.frames).toHaveLength(before);
  worker.send(TURN.replace('r_02', 'r_03'));
  await expect.poll(() => worker.frames.filter((frame) => frame.type === 'approval.requested')).toHaveLength(2);
  worker.input.end();
  expect(await worker.exited).toBe(0);
  expect(worker.frames.filter((frame) => frame.type === 'turn.finished')).toMatchObject([
    { attempt_id: 'r_02', outcome: 'completed' }, { attempt_id: 'r_03', outcome: 'cancelled' },
  ]);
});

it('ignores stop before ready and with no running turn', async () => {
  const worker = fakeWorker({ holdStartup: true });
  worker.send(native(JOB));
  await expect.poll(worker.started).toBe(true);
  worker.send(STOP);
  await tick();
  worker.ready();
  await worker.wait('ready');
  worker.send(STOP);
  await tick();
  worker.input.end();
  expect(await worker.exited).toBe(0);
  expect(worker.interrupts()).toBe(0);
  expect(worker.frames.map((frame) => frame.type)).toEqual(['native_ref', 'ready']);
});

it.each([TURN, ALLOW])('rejects a command before ready: %s', async (command) => {
  const worker = fakeWorker({ holdStartup: true });
  worker.send(native(JOB));
  await expect.poll(worker.started).toBe(true);
  worker.send(command);
  expect(await worker.exited).toBe(1);
  expect(worker.frames).toEqual([expect.objectContaining({ type: 'fatal', code: 'INVALID_MESSAGE' })]);
});

it('disposes the adapter and exits cleanly on EOF during startup', async () => {
  const worker = fakeWorker({ holdStartup: true });
  worker.send(native(JOB));
  await expect.poll(worker.started).toBe(true);
  worker.input.end();
  expect(await worker.exited).toBe(0);
  expect(worker.disposed()).toBe(true);
  expect(worker.frames).toEqual([]);
});

it('rejects a syntactically valid state path that is not absolute on this platform', async () => {
  const worker = fakeWorker();
  const start = native(JOB).replace(/"state":"[^"]+"/, process.platform === 'win32' ? '"state":"/state"' : String.raw`"state":"C:\state"`);
  worker.input.end(start + '\n');
  expect(await worker.exited).toBe(1);
  expect(worker.started()).toBe(false);
  expect(worker.frames).toEqual([expect.objectContaining({ type: 'fatal', code: 'INVALID_MESSAGE' })]);
});

it.each([
  ['bad JSON', '{\n', 'INVALID_MESSAGE'],
  ['blank', '\n', 'INVALID_MESSAGE'],
  ['wrong version', '{"v":2,"type":"stop"}\n', 'UNSUPPORTED_PROTOCOL'],
  ['oversize', 'é'.repeat(MAX_LINE_BYTES / 2) + '\n', 'INVALID_MESSAGE'],
  ['invalid UTF-8', Buffer.from([0xff, 10]), 'INVALID_MESSAGE'],
  ['missing LF', STOP, 'INVALID_MESSAGE'],
  ['turn with no start', TURN + '\n', 'INVALID_MESSAGE'],
  ['second start', JOB + '\n' + JOB + '\n', 'INVALID_MESSAGE'],
  ['CLI runtime', native(JOB).replace('"runtime":"sdk"', '"runtime":"cli"') + '\n', 'UNSUPPORTED'],
])('emits one fatal with a nonzero exit for %s', async (_label, line, code) => {
  const worker = fakeWorker();
  worker.input.end(line);
  expect(await worker.exited).toBe(1);
  expect(worker.frames.filter((frame) => frame.type === 'fatal')).toEqual([expect.objectContaining({ v: 1, code })]);
});

it('accepts exactly 4 MiB including LF with a split UTF-8 character', async () => {
  const worker = fakeWorker();
  const base = '{"v":1,"type":"turn","attempt_id":"r_02","input":{"text":"é"}}\n';
  const line = Buffer.from(base.replace('é', 'é' + 'a'.repeat(MAX_LINE_BYTES - Buffer.byteLength(base))));
  worker.send(native(BOT));
  await worker.wait('ready');
  const split = line.indexOf(0xc3) + 1;
  worker.input.write(line.subarray(0, split));
  worker.input.write(line.subarray(split));
  await worker.wait('turn.finished');
  worker.input.end();
  expect(await worker.exited).toBe(0);
});
