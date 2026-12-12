import path from 'node:path';
import type { Readable } from 'node:stream';
import type { HarnessAdapter, HarnessContext } from '../main/harness/types';
import { emptyUsage } from '../main/models/static-models';
import { RuntimeResolver } from '../main/runtime';
import { defaultSettings } from '../main/settings';
import { readJson, writeJson } from '../main/util/fs';
import type { ApprovalDecision, SessionEvent, SessionMeta } from '../shared/types';
import { probeRoutes } from './doctor';
import { MAX_LINE_BYTES, ProtocolError, parseCommand, serializeFrame } from './protocol';
import type { Command, FatalCode, Outcome, Output, Start } from './protocol';

type Launch = (ctx: HarnessContext, start: Start) => { adapter: HarnessAdapter; harnessVersion: string | null };
const deny: ApprovalDecision = { optionId: 'deny' };

type Turn = { attemptId: string; stopping: boolean; accepted: Promise<void>; result?: { outcome: Outcome; reason: string | null } };
type Approval = { resolve: (decision: ApprovalDecision) => void } | 'decided' | 'withdrawn';

function isNativeAbsolute(value: string): boolean {
  if (value.includes('\0') || !path.isAbsolute(value)) return false;
  return process.platform !== 'win32' || /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(value);
}

class Host {
  private adapter?: HarnessAdapter;
  private startup?: Promise<void>;
  private turn?: Turn;
  private ready = false;
  private closing = false;
  private failed = false;
  private nextApproval = 0;
  private readonly approvals = new Map<string, Approval>();
  private readonly pending = new Set<string>();

  constructor(private readonly launch: Launch, private readonly write: (line: string) => void,
    private readonly stopReading: () => void, private readonly startupMessage: (error: unknown) => string) {}

  private publish(frame: Output): void {
    try { this.write(serializeFrame(frame)); } catch {
      this.fatal('INTERNAL', 'Could not write worker frame');
    }
  }

  fatal(code: FatalCode, message: string): void {
    if (this.closing) return;
    this.closing = this.failed = true;
    this.stopReading();
    // Losing a provider stream after dispatch is not evidence that the turn failed.
    // EOF without a terminal frame lets the engine reconcile it as channel loss.
    if (this.turn && this.adapter?.id === 'claude') {
      this.turn = undefined;
      return;
    }
    this.finish('failed', 'Worker terminated');
    this.publish({ type: 'fatal', code, message });
  }

  private finish(outcome: Outcome, reason: string | null): void {
    const { turn } = this;
    if (!turn) return;
    this.turn = undefined;
    this.withdrawPending();
    this.publish({ type: 'turn.finished', attempt_id: turn.attemptId, outcome, reason });
  }

  private withdrawPending(): void {
    for (const handle of this.pending) {
      const approval = this.approvals.get(handle);
      this.approvals.set(handle, 'withdrawn');
      if (typeof approval === 'object') approval.resolve(deny);
    }
    this.pending.clear();
  }

  private emit(event: SessionEvent): void {
    if (this.closing) return;
    this.publish({ type: 'event', event });
    if (this.closing) return;
    if (this.turn && event.type === 'item.upsert' && event.item.kind === 'turn') {
      const status = event.item.status;
      this.turn.result = status === 'completed' ? { outcome: 'completed', reason: null }
        : status === 'interrupted' ? { outcome: 'cancelled', reason: 'Turn interrupted' }
          : { outcome: 'failed', reason: 'Adapter reported a failed turn' };
    }
    if ((event.type === 'error' && event.fatal) || (event.type === 'status' && (event.status === 'stopped' || event.status === 'error'))) {
      this.fatal('INTERNAL', 'Adapter stopped unexpectedly');
    } else if (event.type === 'status' && event.status === 'idle' && this.turn?.result) {
      // Pi emits the terminal transcript item before it settles its input queue.
      this.finish(this.turn.result.outcome, this.turn.result.reason);
    }
  }

  private context(start: Start): HarnessContext {
    const { session, paths, harness, native_ref } = start;
    const cwd = session.workspace ?? paths.state;
    const settings = defaultSettings();
    settings.pi = { ...settings.pi, sdkPath: harness.sdk };
    const now = Date.now();
    const meta: SessionMeta = {
      id: session.id, title: 'Engine Session', createdAt: now, updatedAt: now, cwd,
      config: { ...(harness.id === 'pi' ? { harness: 'pi', piRuntime: 'sdk' } as const : { harness: 'claude' } as const), model: harness.model, permissionMode: session.permission_mode, projectRoot: cwd },
      status: 'idle', usage: emptyUsage(),
      harnessRef: typeof native_ref?.piSessionFile === 'string' ? { piSessionFile: native_ref.piSessionFile } : {},
    };
    const sessionDir = path.join(paths.state, 'sessions');
    return {
      sessionId: session.id, session: () => meta, settings: () => settings,
      runtime: new RuntimeResolver({ resourcesDir: paths.resources, appRoot: path.dirname(paths.resources), appRuntimeDir: paths.state }, () => settings),
      sessionDir, permissionMode: () => meta.config.permissionMode, effort: () => undefined,
      getApiKey: async () => undefined, mcpServers: async () => [], ownedMcpIds: () => [],
      emit: (event) => this.emit(event),
      updateRef: (patch) => {
        Object.assign(meta.harnessRef, patch);
        if (!this.closing) this.publish({ type: 'native_ref', ref: meta.harnessRef });
      },
      updateMeta: (patch) => { Object.assign(meta, patch); this.emit({ type: 'meta', patch }); },
      // Adapter diagnostics can contain prompt/provider data. Forward only host-owned diagnostics.
      log: () => {},
      readJson: (name) => readJson(path.join(sessionDir, path.basename(name)), null),
      writeJson: (name, data) => writeJson(path.join(sessionDir, path.basename(name)), data),
      requestApproval: (draft) => {
        if (this.closing || !this.turn || this.turn.stopping || harness.id !== 'pi' || session.kind === 'bot' ||
          draft.kind === 'question' || draft.kind === 'elicitation' || draft.questions?.length) return Promise.resolve(deny);
        const handle = `wa_${++this.nextApproval}`;
        return new Promise((resolve) => {
          this.approvals.set(handle, { resolve });
          this.pending.add(handle);
          this.publish({ type: 'approval.requested', handle, request: draft });
        });
      },
    };
  }

  private async start(command: Start): Promise<void> {
    try {
      const { adapter, harnessVersion } = this.launch(this.context(command), command);
      this.adapter = adapter;
      await adapter.start();
      if (this.closing) return;
      this.ready = true;
      this.publish({ type: 'ready', adapter: { id: command.harness.id, runtime: 'sdk' },
        versions: { worker: '0.1.0', node: process.versions.node, harness: harnessVersion } });
    } catch (error) {
      this.fatal('ADAPTER_START_FAILED', command.harness.id === 'claude-code'
        ? 'Claude Code text-only subscription could not be verified.' : this.startupMessage(error));
    }
  }

  accept(command: Exclude<Command, { type: 'doctor' }>): void {
    if (command.type === 'start') {
      if (this.startup) throw new ProtocolError('Duplicate start');
      const { session, harness, paths, native_ref } = command;
      const locations = [session.workspace ?? paths.state, paths.resources, paths.state, harness.sdk, harness.profile];
      if (typeof native_ref?.piSessionFile === 'string') locations.push(native_ref.piSessionFile);
      if (!locations.every(isNativeAbsolute)) throw new ProtocolError('Start paths must be absolute on this platform');
      if (command.harness.runtime !== 'sdk') throw new ProtocolError('Only Pi SDK mode is supported', 'UNSUPPORTED');
      this.startup = this.start(command);
      return;
    }
    if (command.type === 'stop' && (!this.ready || !this.turn)) return;
    if (!this.ready || !this.adapter) throw new ProtocolError('Expected a ready worker');
    switch (command.type) {
      case 'turn': {
        if (this.turn) throw new ProtocolError('A turn is already running');
        const adapter = this.adapter;
        const accepted = Promise.resolve().then(() => {
          if (!this.closing) return adapter.send({ text: command.input.text });
          return undefined;
        });
        const turn: Turn = { attemptId: command.attempt_id, stopping: false, accepted };
        this.turn = turn;
        void turn.accepted.catch(() => {
          if (!this.closing && this.turn === turn) this.finish('failed', 'Adapter did not accept the input');
        });
        break;
      }
      case 'approval.decision': {
        const approval = this.approvals.get(command.handle);
        if (approval === 'withdrawn') return;
        if (!approval || approval === 'decided') throw new ProtocolError('Approval handle is not pending');
        this.approvals.set(command.handle, 'decided');
        this.pending.delete(command.handle);
        approval.resolve(command.outcome === 'allow_once' ? { optionId: 'allow' } : deny);
        break;
      }
      case 'stop': {
        const { turn, adapter } = this;
        if (!turn || turn.stopping) return;
        turn.stopping = true;
        // In the same stdin chunk as turn, stop must not overtake Pi's prompt RPC.
        void turn.accepted.then(() => {
          if (this.closing || this.turn !== turn) return;
          return adapter.interrupt();
        }, () => undefined).catch(() => this.fatal('INTERNAL', 'Adapter could not interrupt the turn'));
        this.withdrawPending();
        break;
      }
    }
  }

  async close(): Promise<number> {
    this.closing = true;
    this.withdrawPending();
    if (this.turn && this.adapter?.id === 'claude') {
      this.failed = true;
      this.turn = undefined;
    }
    try {
      await this.adapter?.dispose();
      await this.startup;
      this.finish('cancelled', 'Worker input closed');
    } catch {
      if (!this.failed) {
        this.failed = true;
        this.finish('failed', 'Adapter disposal failed');
        this.publish({ type: 'fatal', code: 'INTERNAL', message: 'Adapter disposal failed' });
      }
    }
    return this.failed ? 1 : 0;
  }
}

/** Frame bytes before decoding, so fragmented UTF-8, oversize input and unterminated EOF are unambiguous. */
export async function runWorker(input: Readable, write: (line: string) => void, launch: Launch,
  startupMessage: (error: unknown) => string = () => 'Adapter failed to start'): Promise<number> {
  const host = new Host(launch, write, () => input.destroy(), startupMessage);
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let parts: Buffer[] = [];
  let bytes = 0;
  let first = true;
  try {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      let offset = 0;
      while (offset < chunk.length && !input.destroyed) {
        const newline = chunk.indexOf(10, offset);
        const end = newline === -1 ? chunk.length : newline;
        const part = chunk.subarray(offset, end);
        bytes += part.length;
        if (bytes >= MAX_LINE_BYTES) throw new ProtocolError('Command exceeds the line limit');
        parts.push(part);
        if (newline === -1) break;
        let line: string;
        try { line = decoder.decode(Buffer.concat(parts, bytes)); } catch { throw new ProtocolError('Invalid command UTF-8'); }
        parts = [];
        bytes = 0;
        const command = parseCommand(line);
        offset = end + 1;
        if (command.type === 'doctor') {
          if (!first || offset < chunk.length) throw new ProtocolError('Doctor must be the only command');
          if (!isNativeAbsolute(command.cwd) || !command.routes.every(({ binary }) => binary === null || isNativeAbsolute(binary))) {
            throw new ProtocolError('Doctor paths must be absolute on this platform');
          }
          input.destroy();
          write(serializeFrame({ type: 'doctor.result', routes: await probeRoutes(command) }));
          return 0;
        }
        first = false;
        host.accept(command);
      }
    }
    if (bytes) throw new ProtocolError('Unterminated command');
  } catch (error) {
    if (error instanceof ProtocolError) host.fatal(error.code, error.message);
    else host.fatal('INTERNAL', 'Worker input failed');
  }
  return host.close();
}
