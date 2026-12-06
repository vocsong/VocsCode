import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import type { HarnessAdapter } from '../src/main/harness/types';
import { runWorker } from '../src/engine-worker/host';
import { MAX_LINE_BYTES, parseCommand, serializeFrame } from '../src/engine-worker/protocol';
import type { Frame, Output } from '../src/engine-worker/protocol';

const JOB = String.raw`{"v":1,"type":"start","attempt_id":"r_02","session":{"id":"s_01","kind":"job","workspace":"C:\\work\\fixture","permission_mode":"ask"},"harness":{"id":"pi","runtime":"sdk","model":{"provider":"vocs-offline","model":"scripted"},"sdk":"C:\\pi\\node_modules\\@earendil-works\\pi-coding-agent","profile":"C:\\state\\pi-profile"},"paths":{"resources":"C:\\engine\\resources","state":"C:\\state\\s_01"},"native_ref":null}`;
const BOT = '{"v":1,"type":"start","attempt_id":"r_03","session":{"id":"s_02","kind":"bot","workspace":null,"permission_mode":"ask"},"harness":{"id":"pi","runtime":"sdk","model":{"provider":"vocs-offline","model":"scripted"},"sdk":"/opt/pi/pi-coding-agent","profile":"/state/pi-profile"},"paths":{"resources":"/opt/engine/resources","state":"/state/s_02"},"native_ref":{"piSessionFile":"/state/s_02/sessions/a.jsonl"}}';
const TURN = '{"v":1,"type":"turn","input":{"text":"Run the offline fixture"}}';
const ALLOW = '{"v":1,"type":"approval.decision","handle":"wa_1","outcome":"allow_once"}';
const DENY = '{"v":1,"type":"approval.decision","handle":"wa_2","outcome":"deny"}';
const STOP = '{"v":1,"type":"stop"}';

it('accepts all engine-to-worker golden lines', () => {
  for (const line of [JOB, BOT, TURN, ALLOW, DENY, STOP]) expect(JSON.stringify(parseCommand(line))).toBe(line);
});

it.each([
  ['unknown key', '{"v":1,"type":"stop","other":42}', 'INVALID_MESSAGE'],
  ['unknown nested key', TURN.replace('fixture"', 'fixture","other":42'), 'INVALID_MESSAGE'],
  ['missing key', JOB.replace(',"native_ref":null', ''), 'INVALID_MESSAGE'],
  ['wrong version', '{"v":2,"type":"stop"}', 'UNSUPPORTED_PROTOCOL'],
  ['unknown type', '{"v":1,"type":"nope"}', 'INVALID_MESSAGE'],
  ['wrong type', '{"v":1,"type":"turn","input":{"text":5}}', 'INVALID_MESSAGE'],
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
    [{ type: 'turn.finished', outcome: 'completed', reason: null }, '{"v":1,"type":"turn.finished","outcome":"completed","reason":null}'],
    [{ type: 'turn.finished', outcome: 'failed', reason: 'adapter reported an error' }, '{"v":1,"type":"turn.finished","outcome":"failed","reason":"adapter reported an error"}'],
    [{ type: 'turn.finished', outcome: 'cancelled', reason: 'stop requested' }, '{"v":1,"type":"turn.finished","outcome":"cancelled","reason":"stop requested"}'],
    [{ type: 'fatal', code: 'INVALID_MESSAGE', message: 'unknown type: nope' }, '{"v":1,"type":"fatal","code":"INVALID_MESSAGE","message":"unknown type: nope"}'],
  ];
  for (const [frame, golden] of cases) expect(serializeFrame(frame)).toBe(golden + '\n');
});

function fakeWorker() {
  const input = new PassThrough();
  const frames: Frame[] = [];
  const decisions: string[] = [];
  let disposed = false;
  let interrupted = false;
  const exited = runWorker(input, (line) => frames.push(JSON.parse(line) as Frame), (ctx) => {
    const adapter: HarnessAdapter = {
      id: 'pi', busy: false,
      start: async () => { ctx.updateRef({ piSessionFile: '/mock/session.jsonl' }); },
      send: async () => {
        ctx.emit({ type: 'status', status: 'running' });
        void ctx.requestApproval({ kind: 'file_change', title: 'Write notes.txt', toolName: 'write', options: [] }).then((decision) => {
          decisions.push(decision.optionId);
          ctx.emit({ type: 'item.upsert', item: { kind: 'turn', id: 't', ts: 0, status: interrupted ? 'interrupted' : 'completed' } });
          ctx.emit({ type: 'status', status: 'idle' });
          ctx.emit({ type: 'status', status: 'idle' });
        });
      },
      interrupt: async () => { interrupted = true; },
      dispose: async () => { disposed = true; },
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
  return { input, send, wait, exited, frames, decisions, disposed: () => disposed };
}

it.each([[ALLOW, 'wa_1', 'allow'], [DENY, 'wa_2', 'deny']] as const)('resolves a job approval: %s', async (line, oldHandle, result) => {
  const worker = fakeWorker();
  worker.send(JOB);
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

it.each(['unknown', 'duplicate'])('fails for an %s approval handle', async (kind) => {
  const worker = fakeWorker();
  worker.send(JOB);
  await worker.wait('ready');
  worker.send(TURN);
  const { handle } = await worker.wait('approval.requested');
  if (kind === 'duplicate') {
    worker.send(ALLOW.replace('wa_1', handle));
    await worker.wait('turn.finished');
  }
  worker.send(ALLOW.replace('wa_1', kind === 'duplicate' ? handle : 'unknown'));
  expect(await worker.exited).toBe(1);
  expect(worker.frames.at(-1)).toMatchObject({ type: 'fatal', code: 'INVALID_MESSAGE' });
  expect(worker.disposed()).toBe(true);
});

it('auto-denies a bot approval without asking the engine', async () => {
  const worker = fakeWorker();
  worker.send(BOT);
  await worker.wait('ready');
  worker.send(TURN);
  await worker.wait('turn.finished');
  worker.input.end();
  expect(await worker.exited).toBe(0);
  expect(worker.decisions).toEqual(['deny']);
  expect(worker.frames.some((frame) => frame.type === 'approval.requested')).toBe(false);
  expect(worker.frames).toContainEqual(expect.objectContaining({ type: 'event', event: expect.objectContaining({
    type: 'approval.resolved', decision: expect.objectContaining({ optionId: 'deny' }),
  }) }));
});

it('reports cancellation once after the adapter settles', async () => {
  const worker = fakeWorker();
  worker.send(JOB);
  await worker.wait('ready');
  worker.send(TURN);
  await worker.wait('approval.requested');
  worker.send(STOP);
  expect(await worker.wait('turn.finished')).toMatchObject({ outcome: 'cancelled' });
  worker.input.end();
  expect(await worker.exited).toBe(0);
  expect(worker.frames.filter((frame) => frame.type === 'turn.finished')).toHaveLength(1);
});

it.each([
  ['bad JSON', '{\n', 'INVALID_MESSAGE'],
  ['blank', '\n', 'INVALID_MESSAGE'],
  ['wrong version', '{"v":2,"type":"stop"}\n', 'UNSUPPORTED_PROTOCOL'],
  ['oversize', 'é'.repeat(MAX_LINE_BYTES / 2) + '\n', 'INVALID_MESSAGE'],
  ['invalid UTF-8', Buffer.from([0xff, 10]), 'INVALID_MESSAGE'],
  ['missing LF', STOP, 'INVALID_MESSAGE'],
  ['no start', STOP + '\n', 'INVALID_MESSAGE'],
  ['second start', JOB + '\n' + JOB + '\n', 'INVALID_MESSAGE'],
  ['CLI runtime', JOB.replace('"runtime":"sdk"', '"runtime":"cli"') + '\n', 'UNSUPPORTED'],
])('emits one fatal with a nonzero exit for %s', async (_label, line, code) => {
  const worker = fakeWorker();
  worker.input.end(line);
  expect(await worker.exited).toBe(1);
  expect(worker.frames.filter((frame) => frame.type === 'fatal')).toEqual([expect.objectContaining({ v: 1, code })]);
});

it('accepts exactly 4 MiB including LF with a split UTF-8 character', async () => {
  const worker = fakeWorker();
  const base = '{"v":1,"type":"turn","input":{"text":"é"}}\n';
  const line = Buffer.from(base.replace('é', 'é' + 'a'.repeat(MAX_LINE_BYTES - Buffer.byteLength(base))));
  worker.send(BOT);
  await worker.wait('ready');
  const split = line.indexOf(0xc3) + 1;
  worker.input.write(line.subarray(0, split));
  worker.input.write(line.subarray(split));
  await worker.wait('turn.finished');
  worker.input.end();
  expect(await worker.exited).toBe(0);
});
