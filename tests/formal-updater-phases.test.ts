/**
 * L3 formal check (bounded fast-check model, not exhaustive proof): once a newer updater phase
 * starts, events and promise outcomes from an older request cannot change or publish state;
 * untagged errors publish a failure only for an update awaiting restart, including during install.
 * The scripted facade follows electron-updater 6.8.9: in-flight checks and downloads are shared,
 * check events precede settlement, and install or macOS staging failures arrive as events with no
 * request promise to reject. The watchdog ends only the app phase, not the transfer.
 * Not covered: Electron, real feeds and installers, native macOS staging mechanics, shutdown or
 * session-deferred install behaviour.
 */
import { EventEmitter } from 'node:events';
import fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { UpdateService, type UpdaterFacade } from '../src/main/updater';
import { deferred } from '../src/main/util/async';
import type { UpdateProgress, UpdateState } from '../src/shared/types';

type Kind = 'check' | 'download';
type Terminal = 'available' | 'not-available' | 'downloaded' | 'error';
type Request = { version: string };

function makeFacade() {
  const events = new EventEmitter<{
    checking: [];
    available: [string];
    notAvailable: [];
    progress: [UpdateProgress];
    downloaded: [string];
    error: [string];
  }>();
  const calls: { kind: Kind; joined: boolean }[] = [];
  let availableVersion = '';
  function lane<T>(kind: Kind, initialVersion: () => string, onStart?: () => void) {
    let pending: (ReturnType<typeof deferred<T>> & Request) | undefined;
    return {
      request() {
        calls.push({ kind, joined: pending !== undefined });
        if (pending) return pending.promise;
        pending = { ...deferred<T>(), version: initialVersion() };
        onStart?.();
        return pending.promise;
      },
      finish(event: Terminal, result: (version: string) => T) {
        if (!pending) return;
        const { version, resolve, reject } = pending;
        if (event === 'error') {
          // AppUpdater clears the check slot before dispatching its error, and the download
          // slot in finally after dispatch. Events do not expose the request identity.
          if (kind === 'check') pending = undefined;
          const message = `${kind} failed for ${version}`;
          events.emit('error', message);
          if (kind === 'download') pending = undefined;
          reject(new Error(message));
          return;
        }
        if (event === 'available') {
          availableVersion = version;
          events.emit('available', version);
        } else if (event === 'not-available') {
          events.emit('notAvailable');
        } else {
          events.emit('downloaded', version);
        }
        pending = undefined;
        resolve(result(version));
      },
      progress(progress: UpdateProgress) {
        if (pending) events.emit('progress', progress);
      }
    };
  }
  // electron-updater 6.8.9, AppUpdater.js:257–275 and :442–474: share one in-flight
  // request per kind. AppUpdater.js:400–429 emits check outcomes before resolution;
  // :449–474 emits the download error before rejection, and BaseUpdater.js:31–33
  // dispatches the downloaded event in the completion callback. The real facade wraps
  // the promises; sharing identity here models the underlying request and its outcome.
  let checkCount = 0;
  const check = lane<{ version: string }>('check', () => `2.0.${++checkCount}`, () => events.emit('checking'));
  const download = lane<void>('download', () => availableVersion);
  const quitAndInstall = vi.fn<() => void>();
  const emitEventOnlyError = (message: string) => events.emit('error', message);
  const facade: UpdaterFacade = {
    checkForUpdates: check.request,
    downloadUpdate: download.request,
    quitAndInstall,
    onChecking: (cb) => events.on('checking', cb),
    onAvailable: (cb) => events.on('available', cb),
    onNotAvailable: (cb) => events.on('notAvailable', cb),
    onProgress: (cb) => events.on('progress', cb),
    onDownloaded: (cb) => events.on('downloaded', cb),
    onError: (cb) => events.on('error', cb)
  };
  return {
    facade, calls, quitAndInstall, emitEventOnlyError,
    finishCheck: (event: 'available' | 'not-available' | 'error') => check.finish(event, (version) => ({ version })),
    finishDownload: (event: 'downloaded' | 'error') => download.finish(event, () => undefined),
    progress: download.progress
  };
}

const timeoutMs = 1_000;
it('keeps a newer check visible when a timed-out download fails late', async () => {
  vi.useFakeTimers();
  try {
    const fake = makeFacade();
    const published: UpdateState[] = [];
    const service = new UpdateService({ facade: fake.facade, isPackaged: true, isAnySessionLive: () => false,
      push: (state) => published.push(state), log: () => undefined, downloadTimeoutMs: timeoutMs });

    service.check();
    fake.finishCheck('available');
    vi.advanceTimersByTime(timeoutMs);
    expect(service.get()).toEqual({ status: 'error', error: 'download stalled for over 1s' });
    service.check();
    const before = published.length;
    fake.finishDownload('error'); // The watchdog ended only the app phase, not the download.
    fake.finishCheck('not-available');
    await vi.advanceTimersByTimeAsync(0);

    const result = { status: 'up-to-date', checkedAt: Date.now() };
    expect(published.slice(before)).toEqual([result]);
    expect(service.get()).toEqual(result);
  } finally {
    vi.useRealTimers();
  }
});

it('publishes an event-only installer error instead of leaving the restart prompt', () => {
  const fake = makeFacade();
  const published: UpdateState[] = [];
  const service = new UpdateService({ facade: fake.facade, isPackaged: true, isAnySessionLive: () => false,
    push: (state) => published.push(state), log: () => undefined });
  service.check();
  fake.finishCheck('available');
  fake.finishDownload('downloaded');
  expect(service.get()).toEqual({ status: 'restart-pending', version: '2.0.1' });

  const error = 'installer path is missing';
  fake.quitAndInstall.mockImplementation(() => { fake.emitEventOnlyError(error); });
  const before = published.length;
  service.install();

  expect(fake.quitAndInstall).toHaveBeenCalledTimes(1);
  expect(service.get()).toEqual({ status: 'error', error });
  expect(published.slice(before)).toEqual([{ status: 'error', error }]);
});

const command = fc.constantFrom(
  'check', 'timeout', 'available', 'not-available', 'check-error', 'progress', 'downloaded', 'download-error',
  'install', 'event-only-error'
);

it('L3: updater outcomes can change state only for the owning request or restart-pending update', async () => {
  await fc.assert(fc.asyncProperty(fc.array(command, { maxLength: 24 }), async (steps) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    try {
      const fake = makeFacade();
      const published: UpdateState[] = [];
      const service = new UpdateService({ facade: fake.facade, isPackaged: true, isAnySessionLive: () => false,
        push: (state) => published.push({ ...state }), log: () => undefined,
        checkTimeoutMs: timeoutMs, downloadTimeoutMs: timeoutMs });

      // Requests outlive watchdogs. Ownership is assigned by the script, without reading
      // the service's phase, epoch or timer, or consulting the fake's actual call history.
      const pending = new Map<Kind, Request>();
      const expectedCalls: typeof fake.calls = [];
      let expectedInstalls = 0;
      let checkCount = 0;
      let latest: Request | undefined;
      let waiting: Request | undefined;
      let expected: UpdateState = { status: 'idle' };

      for (const [index, step] of steps.entries()) {
        const stepPushes: UpdateState[] = [];
        const before = published.length;
        const label = `after step ${index + 1}: ${step}`;
        const publish = (next: UpdateState) => {
          expected = next;
          stepPushes.push(next);
        };
        if (step === 'check') {
          if (!waiting && expected.status !== 'restart-pending') {
            const existing = pending.get('check');
            latest = waiting = existing ?? { version: `2.0.${++checkCount}` };
            pending.set('check', waiting);
            expectedCalls.push({ kind: 'check', joined: existing !== undefined });
            publish({ status: 'checking' });
            if (!existing) publish({ status: 'checking' }); // the library's new-request event
          }
          service.check();
        } else if (step === 'timeout') {
          if (waiting) {
            const error = waiting === pending.get('check') ? 'check timed out after 1s' : 'download stalled for over 1s';
            waiting = undefined;
            publish({ status: 'error', error });
          }
          vi.advanceTimersByTime(timeoutMs);
        } else if (step === 'progress') {
          const progress = { percent: index + 1, transferred: index + 1, total: 100, bytesPerSecond: 100 };
          const origin = pending.get('download');
          if (origin && origin === waiting && expected.status === 'downloading') publish({ ...expected, progress });
          fake.progress(progress);
        } else if (step === 'install') {
          if (expected.status === 'restart-pending') expectedInstalls++;
          service.install();
        } else if (step === 'event-only-error') {
          const error = `event-only error at step ${index + 1}`;
          // A completed download awaiting restart owns event-only staging or installer failures.
          if (expected.status === 'restart-pending') publish({ status: 'error', error });
          fake.emitEventOnlyError(error);
        } else {
          const kind = step === 'downloaded' || step === 'download-error' ? 'download' : 'check';
          const origin = pending.get(kind);
          const failed = step === 'check-error' || step === 'download-error';
          pending.delete(kind);
          if (origin && failed && origin === latest) {
            waiting = undefined;
            publish({ status: 'error', error: `${kind} failed for ${origin.version}` });
          } else if (origin && !failed && origin === waiting) {
            waiting = undefined;
            const { version } = origin;
            if (step === 'available') {
              publish({ status: 'available', version });
              const existing = pending.get('download');
              latest = waiting = existing ?? { version };
              pending.set('download', waiting);
              expectedCalls.push({ kind: 'download', joined: existing !== undefined });
              publish({ status: 'downloading', version });
            } else if (step === 'not-available') {
              publish({ status: 'up-to-date', checkedAt: Date.now() });
            } else {
              publish({ status: 'restart-pending', version });
            }
          }
          if (step === 'downloaded' || step === 'download-error') {
            fake.finishDownload(step === 'downloaded' ? step : 'error');
          } else {
            fake.finishCheck(step === 'check-error' ? 'error' : step);
          }
        }
        // Drain the shared outcome's continuations without advancing either watchdog.
        await Promise.resolve();
        await Promise.resolve();
        expect(published.slice(before), label).toEqual(stepPushes);
        expect(service.get(), label).toEqual(expected);
        expect(fake.calls, label).toEqual(expectedCalls);
        expect(fake.quitAndInstall, label).toHaveBeenCalledTimes(expectedInstalls);
      }
    } finally {
      vi.useRealTimers();
    }
  }), {
    numRuns: 64,
    seed: process.env.CI ? 20261201 : undefined,
    examples: [
      [['check', 'timeout', 'check', 'not-available', 'check', 'available', 'timeout', 'check', 'available', 'downloaded']],
      [['check', 'timeout', 'check', 'available', 'timeout', 'check', 'download-error']],
      [['check', 'available', 'timeout', 'check', 'progress', 'downloaded', 'not-available']],
      [['check', 'available', 'timeout', 'check', 'available', 'progress', 'download-error']],
      [['check', 'available', 'downloaded', 'install', 'event-only-error', 'install', 'check']],
      [['event-only-error', 'check', 'event-only-error', 'available', 'event-only-error', 'downloaded', 'event-only-error']]
    ]
  });
});
