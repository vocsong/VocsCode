/**
 * L3 formal check (bounded fast-check model, not exhaustive proof): for each watcher the watch
 * answer precedes any reset, each reset waits for ACKs of the previous snapshot and all sent output,
 * and data frames rebuild the current source screen without gaps or duplicates, including after a
 * desktop clear.
 * Not covered: terminal-emulator clear semantics (the fake replaces the whole screen), repeated
 * overflow that exhausts snapshot retries, stale or duplicate snapshot ACKs, terminal closure,
 * resizes, scrollback trimming, failed or oversize sends, the real PTY, browser or relay,
 * re-watching an active viewer, unwatch before the watch answer, unwatch of viewer `a`, and
 * `dropClient` or `dropAll` as generated steps.
 */
import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { RemoteTerminalStreams, type TerminalSource } from '../src/main/remote/terminal-streams';
import type { TerminalSnapshot, TerminalWatcher } from '../src/main/terminal';
import { REMOTE_TERMINAL_CHUNK, REMOTE_TERMINAL_SNAPSHOT_BUDGET, REMOTE_TERMINAL_WINDOW, type RemoteTerminalFrame, type RemoteTerminalSnapshot } from '../src/shared/remote-terminal';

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
    screen: -1,
    output: '',
  };
}

it('L3: each remote terminal viewer reconstructs the source without gaps or duplicates', async () => {
  const controls = fc.constantFrom(
    'finish snapshots', 'flush', 'flood', 'clear',
    'ack data a', 'ack chunk a', 'ack snapshot a', 'ack data b', 'ack chunk b', 'ack snapshot b',
    'watch b', 'unwatch b',
  );
  const writeSize = fc.oneof(
    fc.integer({ min: 1, max: 64 }),
    fc.integer({ min: REMOTE_TERMINAL_CHUNK - 1, max: REMOTE_TERMINAL_CHUNK + 1 }),
    fc.integer({ min: 1, max: REMOTE_TERMINAL_WINDOW }),
  );
  const command = fc.oneof(controls, writeSize.map((chars) => ({ write: chars })));
  type Command = ReturnType<typeof command.generate>['value'];
  // Bias some cases toward replacement snapshots after the initial watch has been released.
  // Keep the burst generated so fast-check can shrink it to the immediate-flush threshold.
  const resync: Command[] = ['finish snapshots', 'flush', 'ack snapshot a', 'clear'];
  const duringResync = fc.tuple(
    fc.integer({ min: REMOTE_TERMINAL_CHUNK, max: REMOTE_TERMINAL_WINDOW - 1 }),
    fc.array(command, { maxLength: 34 }),
  ).map(([chars, tail]): Command[] => [...resync, { write: chars }, 'finish snapshots', ...tail]);
  const stepsArbitrary = fc.oneof(fc.array(command, { maxLength: 40 }), duringResync);
  const blocks = 1 + REMOTE_TERMINAL_WINDOW / REMOTE_TERMINAL_CHUNK;
  const flood = Array.from({ length: blocks }, (_, b) => String(b).repeat(REMOTE_TERMINAL_CHUNK)).join('') + '!';
  await fc.assert(fc.asyncProperty(stepsArbitrary, async (steps) => {
    vi.useFakeTimers();
    let seq = 1;
    let screen = { firstSeq: seq, output: 'before;', ends: ['before;'.length] };
    // Clear does not advance the source seq. Keep old screens for snapshots captured before
    // a clear and frames that the viewer can still receive before its replacement snapshot.
    const screens = [screen];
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
        const sample = { snapshot: screen.output, seq, cols: 80, rows: 24, info };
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
      screen.output += data;
      screen.ends.push(screen.output.length);
      seq++;
      for (const watcher of watchers) watcher.data(seq, data);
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
          const sourceScreen = screens.findIndex(({ firstSeq, ends, output }) => {
            const end = ends[message.seq - firstSeq];
            return end !== undefined && message.snapshot === output.slice(0, end);
          });
          expect(sourceScreen, `${at}: snapshot did not match source at seq ${message.seq}`).toBeGreaterThanOrEqual(0);
          expect(sourceScreen, `${at}: snapshot predates the viewer's screen`).toBeGreaterThanOrEqual(v.screen);
          if (sourceScreen === v.screen) {
            expect(message.snapshot.startsWith(v.output), `${at}: snapshot rolled back output`).toBe(true);
          }
          v.screen = sourceScreen;
          v.floor = message.seq;
          v.snapshotDue = true;
          v.output = message.snapshot;
        } else if (message.kind === 'data') {
          if (v.floor === undefined) throw new Error(`${at}: data preceded watch answer`);
          expect(message.seq, `${at}: data at or below snapshot floor`).toBeGreaterThan(v.floor);
          expect(message.data.length, `${at}: empty frame`).toBeGreaterThan(0);
          v.output += message.data;
          v.charsDue += message.data.length;
          const { firstSeq, ends, output } = screens[v.screen];
          const end = ends[message.seq - firstSeq] ?? 0;
          expect(end, `${at}: data exceeds viewer's source screen at seq ${message.seq}`).toBeGreaterThanOrEqual(v.output.length);
          expect(output.startsWith(v.output), `${at}: gap, duplicate or reordered output`).toBe(true);
        } else {
          throw new Error(`${at}: unexpected frame`);
        }
      }
    };

    try {
      watch('a');
      let flooded = false;
      // Reserve room for one flood and for JSON quotes plus the longest initial/clear screen.
      let writeBudget = REMOTE_TERMINAL_SNAPSHOT_BUDGET - flood.length - 'clear:00;'.length - 2;
      for (const [i, action] of steps.entries()) {
        if (typeof action !== 'string') {
          const chars = Math.min(action.write, writeBudget);
          if (chars > 0) {
            write('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'[i].repeat(chars));
            writeBudget -= chars;
          }
          check(`${i} write ${chars}`);
          continue;
        }
        switch (action) {
          case 'finish snapshots': await finishSnapshots(); break;
          case 'flush': await vi.runAllTimersAsync(); break;
          case 'flood':
            if (!flooded) {
              flooded = true;
              write(flood);
            }
            break;
          case 'clear': {
            // Replace pre-clear output with a distinct screen, without emitting a data frame.
            const output = `clear:${String(i).padStart(2, '0')};`;
            screen = { firstSeq: seq, output, ends: [output.length] };
            screens.push(screen);
            for (const watcher of watchers) watcher.reset(false);
            break;
          }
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
      // alone would let an implementation that silently dropped trailing output or a clear pass.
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
          expect(v.output === screen.output, `${client}: did not reconstruct the current source screen`).toBe(true);
        }
      }
    } finally {
      streams.dropAll();
      vi.useRealTimers();
    }
  }), {
    numRuns: 256,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[['clear']], [[
      { write: 8 }, 'finish snapshots', 'watch b', { write: 12 }, 'flush', 'finish snapshots', 'flush',
      'ack snapshot a', 'ack snapshot b', 'flood', 'ack chunk a', 'finish snapshots',
      'ack data a', 'clear', { write: 16 }, 'finish snapshots',
      'ack data b', { write: 24 }, 'finish snapshots', 'flush',
    ]]],
  });
}, 15_000);
