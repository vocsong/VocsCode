import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startRecording } from '../src/renderer/src/dictation';

class FakeRecorder extends EventTarget {
  static readonly instances: FakeRecorder[] = [];
  state = 'inactive';
  ondataavailable?: (event: { data: Blob }) => void;

  constructor() {
    super();
    FakeRecorder.instances.push(this);
  }

  start() { this.state = 'recording'; }
  stop() {
    this.state = 'inactive';
    const event = new Event('stop');
    this.onstop?.(event);
    this.dispatchEvent(event);
  }
  onstop?: (event: Event) => void;

  emitData(data: Blob) {
    this.ondataavailable?.({ data });
    this.dispatchEvent(Object.assign(new Event('dataavailable'), { data }));
  }
}

const stopTrack = vi.fn();
const closeMeter = vi.fn(async () => undefined);
const decodeAudioData = vi.fn(async (_data: ArrayBuffer) => ({ duration: 0 }));

beforeEach(() => {
  FakeRecorder.instances.length = 0;
  vi.stubGlobal('localStorage', { getItem: () => null });
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop: stopTrack }] }) } });
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('AudioContext', class {
    createAnalyser() { return { fftSize: 0 }; }
    createMediaStreamSource() { return { connect: () => undefined }; }
    close = closeMeter;
    decodeAudioData = decodeAudioData;
  });
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('microphone startup', () => {
  it('does not report ready before the recorder delivers audio, even after start and an empty chunk', async () => {
    const ready = vi.fn();
    const pending = startRecording(new AbortController().signal);
    void pending.then(ready);
    await Promise.resolve();
    const [recorder] = FakeRecorder.instances;
    expect(recorder.state).toBe('recording');
    recorder.dispatchEvent(new Event('start'));
    recorder.emitData(new Blob());
    // Let both the async startup continuation and its readiness callback run, if queued.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(ready).not.toHaveBeenCalled();

    recorder.emitData(new Blob(['encoded audio']));
    const recording = await pending;
    expect(ready).toHaveBeenCalledTimes(1);
    await recording.stop();
    expect(decodeAudioData).toHaveBeenCalledOnce();
    expect(new TextDecoder().decode(decodeAudioData.mock.calls[0][0])).toBe('encoded audio');
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it('releases a stream that arrives after cancellation without starting a recorder', async () => {
    const stream = { getTracks: () => [{ stop: stopTrack }] };
    let open!: (value: typeof stream) => void;
    const acquisition = new Promise<typeof stream>((resolve) => { open = resolve; });
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: () => acquisition } });
    const controller = new AbortController();
    const pending = startRecording(controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    open(stream);
    await rejected;
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(FakeRecorder.instances).toHaveLength(0);
  });

  it('releases the mic if startup is canceled before the first chunk', async () => {
    const controller = new AbortController();
    const pending = startRecording(controller.signal);
    await Promise.resolve();
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await rejected;
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(closeMeter).toHaveBeenCalledOnce();
  });

  it('releases the mic and reports a failure if the recorder never delivers audio', async () => {
    vi.useFakeTimers();
    const pending = startRecording(new AbortController().signal);
    const rejected = expect(pending).rejects.toThrow('did not start recording audio');
    await vi.runAllTimersAsync();
    await rejected;
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(closeMeter).toHaveBeenCalledOnce();
  });
});
