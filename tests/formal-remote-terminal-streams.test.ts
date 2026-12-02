import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { RemoteTerminalStreams, type TerminalSource } from '../src/main/remote/terminal-streams';
import type { TerminalSnapshot, TerminalWatcher } from '../src/main/terminal';
import { REMOTE_TERMINAL_CHUNK, REMOTE_TERMINAL_WINDOW, type RemoteTerminalFrame, type RemoteTerminalSnapshot } from '../src/shared/remote-terminal';

const info: TerminalSnapshot['info'] = { id: 't', sessionId: 's', title: 't', shell: 'bash', shellName: 'bash', cwd: '/', createdAt: 1 };
const clients = ['a', 'b'] as const;
type Client = typeof clients[number];
type Message = RemoteTerminalFrame | ({ kind: 'watch' } & RemoteTerminalSnapshot);

function viewer() {
  return {
    watching: false,
    floor: undefined as number | undefined,
    snapshotDue: false,
    charsDue: 0,
    output: '',
  };
}

it('L3: each remote terminal viewer reconstructs the source without gaps or duplicates', async () => {
  const command = fc.constantFrom(
    'finish snapshots', 'write', 'write', 'flush', 'flood', 'clear',
    'ack data a', 'ack chunk a', 'ack snapshot a', 'ack data b', 'ack chunk b', 'ack snapshot b',
    'watch b', 'unwatch b',
  );
  await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 40 }), async (steps) => {
    vi.useFakeTimers();
    let output = 'before;';
    const ends = [0, output.length]; // source seq -> absolute character offset
    const watchers = new Set<TerminalWatcher>();
    const captures: (() => void)[] = [];
    const source: TerminalSource = {
      list: () => [info],
      watch: (_id, watcher) => {
        watchers.add(watcher);
        return () => { watchers.delete(watcher); };
      },
      snapshot: () => {
        // Like TerminalManager, sample at the call boundary, but return the sample later.
        const sample = { snapshot: output, seq: ends.length - 1, cols: 80, rows: 24, info };
        const { promise, resolve } = Promise.withResolvers<TerminalSnapshot>();
        captures.push(() => resolve(sample));
        return promise;
      },
    };
    const inbox: { client: string; message: Message }[] = [];
    const errors: unknown[] = [];
    const streams = new RemoteTerminalStreams({
      source: () => source,
      send: async (client, message) => {
        inbox.push({ client, message });
        return 'sent';
      },
      log: () => undefined,
    });
    const viewers = { a: viewer(), b: viewer() };
    const watch = (client: Client) => {
      viewers[client].watching = true;
      void streams.watch(client, info.id).then(
        (snap) => { inbox.push({ client, message: { kind: 'watch', ...snap } }); },
        (err: unknown) => { errors.push(err); },
      );
    };
    const write = (data: string) => {
      output += data;
      ends.push(output.length);
      for (const watcher of watchers) watcher.data(ends.length - 1, data);
    };
    const ack = (client: Client, kind: 'data' | 'chunk' | 'snapshot') => {
      const v = viewers[client];
      if (kind !== 'snapshot' && v.charsDue > 0) {
        const chars = kind === 'chunk' ? Math.min(v.charsDue, REMOTE_TERMINAL_CHUNK) : v.charsDue;
        v.charsDue -= chars;
        streams.ack(client, info.id, chars);
      } else if (kind === 'snapshot' && v.snapshotDue) {
        v.snapshotDue = false;
        streams.ack(client, info.id, 0, v.floor);
      }
    };
    const finishSnapshots = async () => {
      for (const finish of captures.splice(0)) finish();
      // Let the source promise, watch/resync continuation and watch answer settle without
      // advancing the clock: release must still be pending when the watch answer arrives.
      for (let i = 0; i < 4; i++) await Promise.resolve();
    };
    const check = (step: string) => {
      expect(errors, step).toEqual([]);
      for (const { client, message } of inbox.splice(0)) {
        const at = `${step}: ${client} ${message.kind}`;
        if (client !== 'a' && client !== 'b') throw new Error(`${at}: unknown client`);
        const v = viewers[client];
        expect(v.watching, `${at}: not watching`).toBe(true);
        expect(message.terminalId, at).toBe(info.id);
        if (message.kind === 'watch' || message.kind === 'reset') {
          expect(v.floor !== undefined, `${at}: watch answer must precede resets`).toBe(message.kind === 'reset');
          expect(v.snapshotDue, `${at}: previous snapshot still unacknowledged`).toBe(false);
          expect(v.charsDue, `${at}: previous output still unacknowledged`).toBe(0);
          const end = ends[message.seq];
          expect(end, `${at}: unknown snapshot floor`).toBeDefined();
          expect(message.snapshot === output.slice(0, end), `${at}: snapshot did not match source at seq ${message.seq}`).toBe(true);
          expect(message.snapshot.startsWith(v.output), `${at}: snapshot rolled back output`).toBe(true);
          v.floor = message.seq;
          v.snapshotDue = true;
          v.output = message.snapshot;
        } else if (message.kind === 'data') {
          if (v.floor === undefined) throw new Error(`${at}: data preceded watch answer`);
          expect(message.seq, `${at}: data at or below snapshot floor`).toBeGreaterThan(v.floor);
          expect(message.data.length, `${at}: empty frame`).toBeGreaterThan(0);
          v.output += message.data;
          v.charsDue += message.data.length;
          expect(ends[message.seq], `${at}: data exceeds source at seq ${message.seq}`).toBeGreaterThanOrEqual(v.output.length);
          expect(output.startsWith(v.output), `${at}: gap, duplicate or reordered output`).toBe(true);
        } else {
          throw new Error(`${at}: unexpected frame`);
        }
      }
    };

    try {
      watch('a');
      let flooded = false;
      for (const [i, action] of steps.entries()) {
        switch (action) {
          case 'finish snapshots': await finishSnapshots(); break;
          case 'flush': await vi.runAllTimersAsync(); break;
          case 'write': write(`step-${i};`); break;
          case 'flood':
            // One ASCII flood per case keeps the whole fake screen within the snapshot budget.
            if (!flooded) {
              flooded = true;
              const blocks = 1 + REMOTE_TERMINAL_WINDOW / REMOTE_TERMINAL_CHUNK;
              write(Array.from({ length: blocks }, (_, b) => String(b).repeat(REMOTE_TERMINAL_CHUNK)).join('') + '!');
            }
            break;
          case 'clear':
            // Exercise reset scheduling, not the PTY's screen contents. Captures may be pending.
            for (const watcher of watchers) watcher.reset(false);
            break;
          case 'ack data a': ack('a', 'data'); break;
          case 'ack data b': ack('b', 'data'); break;
          case 'ack chunk a': ack('a', 'chunk'); break;
          case 'ack chunk b': ack('b', 'chunk'); break;
          case 'ack snapshot a': ack('a', 'snapshot'); break;
          case 'ack snapshot b': ack('b', 'snapshot'); break;
          case 'watch b': if (!viewers.b.watching) watch('b'); break;
          case 'unwatch b':
            if (viewers.b.floor !== undefined) {
              streams.unwatch('b', info.id);
              viewers.b = viewer();
            }
            break;
        }
        check(`${i} ${action}`);
      }
      // Exact equality is required once the source stops and the viewers catch up. A prefix
      // alone would let an implementation that silently dropped trailing output pass.
      for (let round = 0; round < 4; round++) {
        await finishSnapshots();
        check(`drain ${round}: snapshots`);
        await vi.runAllTimersAsync();
        check(`drain ${round}: frames`);
        for (const client of clients) {
          ack(client, 'snapshot');
          ack(client, 'data');
        }
      }
      expect(captures, 'snapshot delivery settled').toHaveLength(0);
      for (const client of clients) {
        const v = viewers[client];
        if (v.watching) {
          expect(v.floor, `${client}: missing watch answer`).toBeDefined();
          expect(v.output === output, `${client}: did not reconstruct all source output`).toBe(true);
        }
      }
    } finally {
      streams.dropAll();
      vi.useRealTimers();
    }
  }), {
    numRuns: 256,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[[
      'write', 'finish snapshots', 'watch b', 'write', 'flush', 'finish snapshots', 'flush',
      'ack snapshot a', 'ack snapshot b', 'flood', 'ack chunk a', 'finish snapshots',
      'ack data a', 'clear', 'write', 'finish snapshots',
      'ack data b', 'write', 'finish snapshots', 'flush',
    ]]],
  });
}, 15_000);
