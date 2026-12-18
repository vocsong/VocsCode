/**
 * Live dictation capture and rolling-window controller: downsampling to 16 kHz PCM, silence/pause
 * detection, single-in-flight rolling transcription, pause commits with prompt carry-over, safety
 * window splitting with overlap deduplication, and clean finalization/cancellation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DICTATION_SAMPLE_RATE, LivePcmBuffer, downsampleTo16k } from '../src/renderer/src/dictation';
import { LiveDictationSession } from '../src/renderer/src/live-dictation';

function tone(seconds: number, rate = DICTATION_SAMPLE_RATE, amp = 0.25): Float32Array {
  const n = Math.round(seconds * rate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.sin((2 * Math.PI * 440 * i) / rate) * amp;
  return out;
}

function silence(seconds: number, rate = DICTATION_SAMPLE_RATE): Float32Array {
  return new Float32Array(Math.round(seconds * rate));
}

function fakeRecording(pcm: LivePcmBuffer) {
  return {
    level: () => 0.5,
    slice: (fromSample: number) => pcm.sliceWav(fromSample),
    hasSpeechSince: (fromSample: number) => pcm.hasSpeechSince(fromSample),
    stop: vi.fn(async () => pcm.sliceWav(0).wav),
    cancel: vi.fn(() => undefined)
  };
}

describe('live PCM buffer', () => {
  it('downsamples 48 kHz audio to 16 kHz mono WAV and detects trailing silence', () => {
    const pcm = new LivePcmBuffer();
    const down = downsampleTo16k(tone(1, 48_000, 0.3), 48_000);
    expect(down.length).toBe(DICTATION_SAMPLE_RATE);

    pcm.push(tone(1, 48_000, 0.3), 48_000);
    expect(pcm.totalSamples).toBe(DICTATION_SAMPLE_RATE);
    expect(pcm.trailingSilenceMs()).toBe(0);
    expect(pcm.hasSpeechSince(0)).toBe(true);

    pcm.push(silence(0.8, 48_000), 48_000);
    expect(pcm.trailingSilenceMs()).toBeGreaterThanOrEqual(750);
    expect(pcm.hasSpeechSince(DICTATION_SAMPLE_RATE)).toBe(false);

    const slice = pcm.sliceWav(0);
    expect(slice.wav).not.toBeNull();
    expect(new TextDecoder().decode(slice.wav!.subarray(0, 4))).toBe('RIFF');
    // Pure silence window returns null WAV so Whisper never hallucinates.
    expect(pcm.sliceWav(DICTATION_SAMPLE_RATE).wav).toBeNull();
  });
});

describe('LiveDictationSession', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('streams updates while speaking, commits on pause with prompt context, and skips redundant final work', async () => {
    const pcm = new LivePcmBuffer();
    const rec = fakeRecording(pcm);
    const updates: string[] = [];
    const errors: Error[] = [];
    const responses = ['hello world', 'hello world', 'how are you'];
    const transcribe = vi.fn(async (_wav: Uint8Array, _prompt?: string) => responses.shift() ?? '');

    const session = new LiveDictationSession({
      recording: rec,
      engine: 'local',
      transcribe,
      onUpdate: (t) => updates.push(t),
      onError: (e) => errors.push(e)
    });
    session.start();

    // First spoken phrase, still talking (no trailing silence).
    pcm.push(tone(0.8), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(transcribe.mock.calls[0][1]).toBeUndefined();
    expect(updates).toEqual(['hello world']);

    // User pauses for 0.8 s -> pause commit locks "hello world".
    pcm.push(silence(0.8), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);
    expect(transcribe).toHaveBeenCalledTimes(2);

    // Second phrase arrives -> sent with "hello world" as prompt context and merged cleanly.
    pcm.push(tone(0.8), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);
    expect(transcribe).toHaveBeenCalledTimes(3);
    expect(transcribe.mock.calls[2][1]).toBe('hello world');
    expect(updates[updates.length - 1]).toBe('hello world how are you');

    // User stays silent before clicking Stop -> finish() reuses already-transcribed text with no extra call.
    pcm.push(silence(0.5), DICTATION_SAMPLE_RATE);
    const final = await session.finish();
    expect(final).toEqual({ text: 'hello world how are you', hadError: false });
    expect(transcribe).toHaveBeenCalledTimes(3);
    expect(errors).toHaveLength(0);
    expect(rec.stop).toHaveBeenCalledTimes(1);
  });

  it('keeps at most one live request in flight and finalizes trailing speech on stop', async () => {
    const pcm = new LivePcmBuffer();
    const rec = fakeRecording(pcm);
    const updates: string[] = [];
    let releaseFirst!: (text: string) => void;
    const transcribe = vi
      .fn()
      .mockImplementationOnce(() => new Promise<string>((resolve) => { releaseFirst = resolve; }))
      .mockImplementationOnce(async () => 'fix the login bug');

    const session = new LiveDictationSession({
      recording: rec,
      engine: 'local',
      transcribe,
      onUpdate: (t) => updates.push(t),
      onError: () => undefined
    });
    session.start();

    pcm.push(tone(0.6), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);
    expect(transcribe).toHaveBeenCalledTimes(1);

    // Even if more time passes while request #1 is pending, no second request starts.
    pcm.push(tone(0.6), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(2100);
    expect(transcribe).toHaveBeenCalledTimes(1);

    // User stops while #1 is in flight and more speech arrived after #1's snapshot.
    const finishing = session.finish();
    releaseFirst('fix the');
    const final = await finishing;
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(final).toEqual({ text: 'fix the login bug', hadError: false });
    expect(updates).toContain('fix the');
  });

  it('splits continuous long speech at the safety window cap without duplicating overlapping words', async () => {
    const pcm = new LivePcmBuffer();
    const rec = fakeRecording(pcm);
    const updates: string[] = [];
    const transcribe = vi
      .fn()
      .mockResolvedValueOnce('refactor the authentication middleware')
      .mockResolvedValueOnce('middleware to support OAuth');

    const session = new LiveDictationSession({
      recording: rec,
      engine: 'local',
      transcribe,
      onUpdate: (t) => updates.push(t),
      onError: () => undefined
    });
    session.start();

    // 14.5 s of continuous speech hits the safety window cap and commits with a short audio overlap.
    pcm.push(tone(14.5), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);
    expect(updates[0]).toBe('refactor the authentication middleware');

    pcm.push(tone(1.0), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);
    expect(updates[1]).toBe('refactor the authentication middleware to support OAuth');
    expect(transcribe.mock.calls[1][1]).toBe('refactor the authentication middleware');

    session.cancel();
    expect(rec.cancel).toHaveBeenCalledTimes(1);
  });

  it('preserves genuine repeated words across a clean pause commit', async () => {
    const pcm = new LivePcmBuffer();
    const rec = fakeRecording(pcm);
    const updates: string[] = [];
    const responses = ['set the count to two', 'two more tests are failing'];
    const transcribe = vi.fn(async () => responses.shift() ?? '');

    const session = new LiveDictationSession({
      recording: rec,
      engine: 'local',
      transcribe,
      onUpdate: (t) => updates.push(t),
      onError: () => undefined
    });
    session.start();

    pcm.push(tone(0.8), DICTATION_SAMPLE_RATE);
    pcm.push(silence(0.8), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);
    expect(updates[0]).toBe('set the count to two');

    pcm.push(tone(0.8), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);
    expect(updates[1]).toBe('set the count to two two more tests are failing');
    session.cancel();
  });

  it('bounds window growth at the safety cap even when continuous noise transcribes as empty', async () => {
    const pcm = new LivePcmBuffer();
    const rec = fakeRecording(pcm);
    const sizes: number[] = [];
    const transcribe = vi.fn(async (wav: Uint8Array) => {
      sizes.push(wav.length);
      return '';
    });

    const session = new LiveDictationSession({
      recording: rec,
      engine: 'local',
      transcribe,
      onUpdate: () => undefined,
      onError: () => undefined
    });
    session.start();

    pcm.push(tone(14.5), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);
    pcm.push(tone(1.0), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);

    expect(sizes).toHaveLength(2);
    // Second request covers only the ~0.4 s overlap + 1.0 s new audio, not 15.5 s.
    expect(sizes[1]).toBeLessThan(sizes[0] / 4);
    session.cancel();
  });

  it('reports a live transcription error once, halts polling, and attempts recovery on finish', async () => {
    const pcm = new LivePcmBuffer();
    const rec = fakeRecording(pcm);
    const errors: Error[] = [];
    const transcribe = vi
      .fn()
      .mockRejectedValueOnce(new Error('Temporary glitch'))
      .mockResolvedValueOnce('recovered on stop');

    const session = new LiveDictationSession({
      recording: rec,
      engine: 'local',
      transcribe,
      onUpdate: () => undefined,
      onError: (e) => errors.push(e)
    });
    session.start();

    pcm.push(tone(1.0), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(2800);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(errors.map((e) => e.message)).toEqual(['Temporary glitch']);

    // Finishing recovers the clip instead of silently dropping everything said after the glitch.
    expect(await session.finish()).toEqual({ text: 'recovered on stop', hadError: false });
    expect(transcribe).toHaveBeenCalledTimes(2);
  });

  it('keeps text captured before a failure if final recovery also fails', async () => {
    const pcm = new LivePcmBuffer();
    const rec = fakeRecording(pcm);
    const errors: Error[] = [];
    const transcribe = vi
      .fn()
      .mockResolvedValueOnce('first part')
      .mockRejectedValueOnce(new Error('Network down'))
      .mockRejectedValueOnce(new Error('Still down'));

    const session = new LiveDictationSession({
      recording: rec,
      engine: 'local',
      transcribe,
      onUpdate: () => undefined,
      onError: (e) => errors.push(e)
    });
    session.start();

    pcm.push(tone(0.8), DICTATION_SAMPLE_RATE);
    pcm.push(silence(0.8), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);

    pcm.push(tone(0.8), DICTATION_SAMPLE_RATE);
    await vi.advanceTimersByTimeAsync(700);
    expect(errors.map((e) => e.message)).toEqual(['Network down']);

    expect(await session.finish()).toEqual({ text: 'first part', hadError: true });
  });
});
