import { posix, win32 } from 'node:path';
import type { SessionEvent } from '../shared/types';

export const VERSION = 1;
export const MAX_LINE_BYTES = 4_194_304;
export type Outcome = 'completed' | 'failed' | 'cancelled';
export type Decision = 'allow_once' | 'deny';
export type FatalCode = 'INVALID_MESSAGE' | 'UNSUPPORTED_PROTOCOL' | 'UNSUPPORTED' | 'ADAPTER_START_FAILED' | 'INTERNAL';
export type Start = {
  v: typeof VERSION;
  type: 'start';
  session: ({ kind: 'job'; workspace: string } | { kind: 'bot'; workspace: null }) & { id: string; permission_mode: 'ask' };
  harness: { id: 'pi' | 'claude-code'; runtime: 'sdk' | 'cli'; model: { provider: string; model: string }; sdk: string; profile: string };
  paths: { resources: string; state: string };
  native_ref: Record<string, unknown> | null;
};
export type Route = 'claude-code' | 'antigravity';
export type Doctor = { v: typeof VERSION; type: 'doctor'; cwd: string; routes: { route: Route; binary: string | null }[] };
export type RouteResult = {
  route: Route;
  status: 'ready' | 'missing' | 'incompatible' | 'sign_in_needed' | 'route_verified' | 'route_mismatch' | 'target_unavailable' | 'unknown';
  auth: 'subscription' | 'api_key' | 'other' | null;
  version: string | null;
  detail: string | null;
};
export type Command = Start | Doctor | (({ type: 'turn'; attempt_id: string; input: { text: string } } | { type: 'stop' } |
  { type: 'approval.decision'; handle: string; outcome: Decision }) & { v: typeof VERSION });
export type Output =
  | { type: 'ready'; adapter: { id: 'pi' | 'claude-code'; runtime: 'sdk' }; versions: { worker: string; node: string; harness: string | null } }
  | { type: 'doctor.result'; routes: RouteResult[] }
  | { type: 'event'; event: SessionEvent }
  | { type: 'approval.requested'; handle: string; request: object }
  | { type: 'native_ref'; ref: object }
  | { type: 'turn.finished'; attempt_id: string; outcome: Outcome; reason: string | null }
  | { type: 'fatal'; code: FatalCode; message: string };
export type Frame = Output & { v: typeof VERSION };

export class ProtocolError extends Error {
  constructor(message: string, readonly code: FatalCode = 'INVALID_MESSAGE') { super(message); }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, ...expected: string[]): boolean {
  return Object.keys(value).length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function absolute(value: unknown): boolean {
  return typeof value === 'string' && !value.includes('\0') && (posix.isAbsolute(value) ||
    (win32.isAbsolute(value) && /^(?:[a-z]:|[\\/]{2})/i.test(value)));
}

function validStart(frame: Record<string, unknown>): boolean {
  const { session, harness, paths, native_ref } = frame;
  return keys(frame, 'v', 'type', 'session', 'harness', 'paths', 'native_ref') &&
    record(session) && keys(session, 'id', 'kind', 'workspace', 'permission_mode') &&
    typeof session.id === 'string' && session.permission_mode === 'ask' &&
    ((session.kind === 'job' && absolute(session.workspace)) || (session.kind === 'bot' && session.workspace === null)) &&
    record(harness) && keys(harness, 'id', 'runtime', 'model', 'sdk', 'profile') &&
    (harness.runtime === 'sdk' || harness.runtime === 'cli') && absolute(harness.sdk) && absolute(harness.profile) &&
    record(harness.model) && keys(harness.model, 'provider', 'model') &&
    typeof harness.model.provider === 'string' && typeof harness.model.model === 'string' &&
    (harness.id === 'pi' || (harness.id === 'claude-code' && session.kind === 'job' && native_ref === null &&
      harness.runtime === 'sdk' && harness.model.provider === 'claude-code')) &&
    record(paths) && keys(paths, 'resources', 'state') && absolute(paths.resources) && absolute(paths.state) &&
    (native_ref === null || record(native_ref));
}

export function parseCommand(line: string): Command {
  if (Buffer.byteLength(line) + 1 > MAX_LINE_BYTES) throw new ProtocolError('Command exceeds the line limit');
  let frame: unknown;
  try { frame = JSON.parse(line); } catch { throw new ProtocolError('Malformed JSON command'); }
  if (!record(frame)) throw new ProtocolError('Expected a command object');
  if (!Object.hasOwn(frame, 'v')) throw new ProtocolError('Missing protocol version');
  if (frame.v !== VERSION) throw new ProtocolError('Unsupported protocol version', 'UNSUPPORTED_PROTOCOL');
  const [first, second] = Object.keys(frame);
  if (first !== 'v' || second !== 'type') throw new ProtocolError('Expected v and type first');
  switch (frame.type) {
    case 'start':
      if (validStart(frame)) return frame as Start;
      break;
    case 'doctor':
      if (keys(frame, 'v', 'type', 'cwd', 'routes') && absolute(frame.cwd) &&
        Array.isArray(frame.routes) && frame.routes.length <= 8 && frame.routes.every((entry: unknown) =>
          record(entry) && keys(entry, 'route', 'binary') &&
          (entry.route === 'claude-code' || entry.route === 'antigravity') && (entry.binary === null || absolute(entry.binary)))) {
        return frame as Doctor;
      }
      break;
    case 'turn':
      if (keys(frame, 'v', 'type', 'attempt_id', 'input') && typeof frame.attempt_id === 'string' &&
        record(frame.input) && keys(frame.input, 'text') && typeof frame.input.text === 'string' && frame.input.text.length > 0) {
        return { v: VERSION, type: 'turn', attempt_id: frame.attempt_id, input: { text: frame.input.text } };
      }
      break;
    case 'approval.decision':
      if (keys(frame, 'v', 'type', 'handle', 'outcome') && typeof frame.handle === 'string' && (frame.outcome === 'allow_once' || frame.outcome === 'deny')) {
        return { v: VERSION, type: 'approval.decision', handle: frame.handle, outcome: frame.outcome };
      }
      break;
    case 'stop':
      if (keys(frame, 'v', 'type')) return { v: VERSION, type: 'stop' };
      break;
    default:
      throw new ProtocolError('Unknown command type');
  }
  throw new ProtocolError('Invalid command fields');
}

export function serializeFrame(frame: Output): string {
  const line = JSON.stringify({ v: VERSION, ...frame }) + '\n';
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) throw new ProtocolError('Output exceeds the line limit', 'INTERNAL');
  return line;
}
