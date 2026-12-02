import { EventEmitter } from 'node:events';
import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { UpdateService, type UpdaterFacade } from '../src/main/updater';
import { deferred } from '../src/main/util/async';
import type { UpdateProgress, UpdateState } from '../src/shared/types';

type Kind = 'check' | 'download';
type Operation = { kind: Kind; id: number; version: string; settled: boolean };

function makeFacade() {
  const events = new EventEmitter<{
    checking: [];
    available: [string];
    notAvailable: [];
    progress: [UpdateProgress];
    downloaded: [string];
    error: [string];
  }>();
  const calls: { kind: Kind; resolve: () => void; reject: (error: Error) => void }[] = [];
  const request = <T>(kind: Kind, result: T): Promise<T> => {
    const { promise, resolve, reject } = deferred<T>();
    calls.push({ kind, resolve: () => resolve(result), reject });
    return promise;
  };
  const facade: UpdaterFacade = {
    checkForUpdates: () => request('check', null),
    downloadUpdate: () => request('download', undefined),
    quitAndInstall: () => undefined,
    onChecking: (cb) => events.on('checking', cb),
    onAvailable: (cb) => events.on('available', cb),
    onNotAvailable: (cb) => events.on('notAvailable', cb),
    onProgress: (cb) => events.on('progress', cb),
    onDownloaded: (cb) => events.on('downloaded', cb),
    onError: (cb) => events.on('error', cb)
  };
  return { facade, events, calls };
}

const timeoutMs = 1_000;
const event = fc.constantFrom('notAvailable', 'available', 'checking', 'progress', 'downloaded', 'error', 'resolve', 'reject');
const source = fc.constantFrom('newest', 'previous', 'oldest');
const command = fc.oneof(fc.constantFrom('check', 'timeout'), fc.tuple(event, source));

it('L3: once a newer updater phase starts, older phases cannot change or publish state', async () => {
  await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 24 }), async (steps) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const { facade, events, calls } = makeFacade();
      const published: UpdateState[] = [];
      const service = new UpdateService({ facade, isPackaged: true, isAnySessionLive: () => false,
        push: (state) => published.push({ ...state }), log: () => undefined,
        checkTimeoutMs: timeoutMs, downloadTimeoutMs: timeoutMs });

      // Assign ownership to requests in the script, not by reading UpdateService's epoch or phase.
      const operations: Operation[] = [];
      let active: Operation | undefined;
      let expected: UpdateState = { status: 'idle' };
      const publish = (next: UpdateState, stepPushes: UpdateState[]) => {
        expected = next;
        stepPushes.push(next);
      };
      const start = (kind: Kind, version: string) => {
        active = { kind, id: operations.length, version, settled: false };
        operations.push(active);
      };
      const fail = (error: string, stepPushes: UpdateState[]) => {
        const version = active?.kind === 'download' ? active.version : undefined;
        active = undefined;
        publish(version ? { status: 'error', version, error } : { status: 'error', error }, stepPushes);
      };

      for (const [index, step] of steps.entries()) {
        const stepPushes: UpdateState[] = [];
        const before = published.length;
        const label = `after step ${index + 1}: ${JSON.stringify(step)}`;
        if (step === 'check') {
          if (!active && expected.status !== 'restart-pending') {
            start('check', `2.0.${operations.length + 1}`);
            publish({ status: 'checking' }, stepPushes);
          }
          service.check();
        } else if (step === 'timeout') {
          if (active) fail(active.kind === 'check' ? 'check timed out after 1s' : 'download stalled for over 1s', stepPushes);
          vi.advanceTimersByTime(timeoutMs);
        } else {
          const [signal, from] = step;
          const origin = operations.at(from === 'newest' ? -1 : from === 'previous' ? -2 : 0);
          const current = origin !== undefined && origin === active;
          const stale = origin !== undefined && origin.id < operations.length - 1;
          // Only script signals for an active request or one actually superseded, not a retired
          // request awaiting replacement. The fake retains origin; facade events carry no such ID.
          if (origin && (current || stale)) {
            const { id, kind, version } = origin;
            if (signal === 'resolve' || signal === 'reject') {
              if (!origin.settled) {
                const call = calls[id];
                if (!call) throw new Error(`missing facade call for operation ${id}`);
                origin.settled = true;
                if (signal === 'resolve') {
                  if (current) active = undefined;
                  call.resolve();
                } else {
                  const error = `rejection from ${kind} ${id + 1}`;
                  if (current) fail(error, stepPushes);
                  call.reject(new Error(error));
                }
              }
            } else if (signal === 'error') {
              const error = `event from ${kind} ${id + 1}`;
              if (current) fail(error, stepPushes);
              events.emit('error', error);
            } else if (kind === 'check') {
              if (signal === 'checking') {
                if (current) publish({ status: 'checking' }, stepPushes);
                events.emit('checking');
              } else if (signal === 'available') {
                if (current) {
                  publish({ status: 'available', version }, stepPushes);
                  start('download', version);
                  publish({ status: 'downloading', version }, stepPushes);
                }
                events.emit('available', version);
              } else if (signal === 'notAvailable') {
                if (current) {
                  active = undefined;
                  publish({ status: 'up-to-date', checkedAt: Date.now() }, stepPushes);
                }
                events.emit('notAvailable');
              }
            } else if (signal === 'progress') {
              const progress = { percent: index + 1, transferred: index + 1, total: 100, bytesPerSecond: 100 };
              if (current) publish({ status: 'downloading', version, progress }, stepPushes);
              events.emit('progress', progress);
            } else if (signal === 'downloaded') {
              if (current) {
                active = undefined;
                publish({ status: 'restart-pending', version }, stepPushes);
              }
              events.emit('downloaded', version);
            }
          }
        }
        // Drain promise continuations without advancing either watchdog.
        await Promise.resolve();
        await Promise.resolve();
        expect(published.slice(before), label).toEqual(stepPushes);
        expect(service.get(), label).toEqual(expected);
        expect(calls.map(({ kind }) => kind), label).toEqual(operations.map(({ kind }) => kind));
      }
    } finally {
      vi.useRealTimers();
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [[['check', 'timeout', 'check', ['available', 'oldest']]]]
  });
});
