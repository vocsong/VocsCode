/**
 * Composer dictation, renderer half: records the microphone with MediaRecorder, then decodes and
 * resamples the clip to the 16 kHz mono 16-bit WAV every engine takes (whisper.cpp reads nothing
 * else without ffmpeg). Main does the transcription, so no key or model ever reaches this side.
 */

import { loadMicrophoneDeviceId } from './microphone-preference';

export const DICTATION_SAMPLE_RATE = 16_000;
/** A dictation is a prompt, not a meeting: stop on our own well inside every engine's upload limit. */
export const MAX_DICTATION_SECONDS = 300;
/** Below this peak the clip is silence; Whisper invents text for silence ("Thank you."), so it is never sent. */
const SILENCE_PEAK = 0.01;
const MIN_SECONDS = 0.3;

/** 16-bit PCM WAV bytes for mono samples in [-1, 1]. */
export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Loudest sample, to tell a spoken clip from silence. */
export function peakOf(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
  }
  return peak;
}

/** Resamples mono PCM to 16 kHz (box-averaged when downsampling, linearly interpolated otherwise). */
export function downsampleTo16k(samples: Float32Array, sourceRate: number): Float32Array {
  if (!samples.length || sourceRate <= 0 || sourceRate === DICTATION_SAMPLE_RATE) return new Float32Array(samples);
  const ratio = sourceRate / DICTATION_SAMPLE_RATE;
  const outLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outLength);
  if (ratio > 1) {
    for (let i = 0; i < outLength; i++) {
      const start = Math.floor(i * ratio);
      const end = Math.min(samples.length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j++) sum += samples[j] ?? 0;
      out[i] = sum / (end - start);
    }
    return out;
  }
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = samples[Math.min(idx, samples.length - 1)] ?? 0;
    const b = samples[Math.min(idx + 1, samples.length - 1)] ?? 0;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export interface LiveAudioSlice {
  /** 16 kHz mono WAV covering `[fromSample, endSample]`, or null when too short or silent. */
  wav: Uint8Array | null;
  /** Total 16 kHz samples captured so far (the end of this slice). */
  endSample: number;
  /** Milliseconds of trailing quiet at the end of the buffer, for pause commits. */
  trailingSilenceMs: number;
}

const MAX_LIVE_BUFFER_SAMPLES = 45 * DICTATION_SAMPLE_RATE;
const SILENCE_BLOCK_SAMPLES = Math.round(0.05 * DICTATION_SAMPLE_RATE);
const MAX_TRAILING_SILENCE_MS = 5000;

/** Bounded rolling 16 kHz mono PCM ring buffer for live dictation slices and pause detection. */
export class LivePcmBuffer {
  private readonly chunks: Float32Array[] = [];
  private startOffset = 0;
  totalSamples = 0;

  push(samples: Float32Array, sourceRate: number): void {
    const resampled = downsampleTo16k(samples, sourceRate);
    if (!resampled.length) return;
    this.chunks.push(resampled);
    this.totalSamples += resampled.length;
    while (this.chunks.length > 1 && this.totalSamples - this.startOffset > MAX_LIVE_BUFFER_SAMPLES) {
      const dropped = this.chunks.shift();
      if (dropped) this.startOffset += dropped.length;
    }
  }

  private extract(fromSample: number): Float32Array {
    const from = Math.max(fromSample, this.startOffset);
    const length = this.totalSamples - from;
    if (length <= 0) return new Float32Array(0);
    const out = new Float32Array(length);
    let cursor = this.startOffset;
    let written = 0;
    for (const chunk of this.chunks) {
      const chunkEnd = cursor + chunk.length;
      if (chunkEnd > from) {
        const sliceStart = Math.max(0, from - cursor);
        out.set(chunk.subarray(sliceStart), written);
        written += chunk.length - sliceStart;
      }
      cursor = chunkEnd;
    }
    return out;
  }

  hasSpeechSince(fromSample: number): boolean {
    const from = Math.max(fromSample, this.startOffset);
    if (from >= this.totalSamples) return false;
    let cursor = this.startOffset;
    for (const chunk of this.chunks) {
      const chunkEnd = cursor + chunk.length;
      if (chunkEnd > from) {
        const start = Math.max(0, from - cursor);
        for (let i = start; i < chunk.length; i++) {
          if (Math.abs(chunk[i] ?? 0) >= SILENCE_PEAK) return true;
        }
      }
      cursor = chunkEnd;
    }
    return false;
  }

  trailingSilenceMs(): number {
    if (!this.chunks.length) return 0;
    const maxSamples = Math.round((MAX_TRAILING_SILENCE_MS / 1000) * DICTATION_SAMPLE_RATE);
    let quietSamples = 0;
    let blockCount = 0;
    let blockPeak = 0;
    for (let c = this.chunks.length - 1; c >= 0; c--) {
      const chunk = this.chunks[c];
      if (!chunk) continue;
      for (let i = chunk.length - 1; i >= 0; i--) {
        const v = Math.abs(chunk[i] ?? 0);
        if (v > blockPeak) blockPeak = v;
        blockCount++;
        if (blockCount >= SILENCE_BLOCK_SAMPLES) {
          if (blockPeak >= SILENCE_PEAK) return Math.round((quietSamples / DICTATION_SAMPLE_RATE) * 1000);
          quietSamples += blockCount;
          blockCount = 0;
          blockPeak = 0;
          if (quietSamples >= maxSamples) return MAX_TRAILING_SILENCE_MS;
        }
      }
    }
    if (blockCount > 0 && blockPeak < SILENCE_PEAK) quietSamples += blockCount;
    return Math.min(MAX_TRAILING_SILENCE_MS, Math.round((quietSamples / DICTATION_SAMPLE_RATE) * 1000));
  }

  sliceWav(fromSample: number): LiveAudioSlice {
    const endSample = this.totalSamples;
    const trailingSilenceMs = this.trailingSilenceMs();
    const samples = this.extract(fromSample);
    if (samples.length < MIN_SECONDS * DICTATION_SAMPLE_RATE || peakOf(samples) < SILENCE_PEAK) {
      return { wav: null, endSample, trailingSilenceMs };
    }
    return { wav: encodeWav(samples, DICTATION_SAMPLE_RATE), endSample, trailingSilenceMs };
  }
}

/** A failed getUserMedia, said in terms of what the user can do about it. */
export function microphoneError(e: unknown): Error {
  const name = (e as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return new Error('Microphone access is blocked. On Windows allow desktop apps under Settings → Privacy & security → Microphone; on macOS allow Vocs Code under System Settings → Privacy & Security → Microphone.');
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return new Error('No microphone was found.');
  if (name === 'NotReadableError') return new Error('The microphone is in use by another app or could not be opened.');
  return new Error(`Could not start the microphone: ${(e as Error)?.message ?? String(e)}`);
}

export interface Recording {
  /** Stops recording and answers the clip as WAV, or null when it was too short or silent. */
  stop(): Promise<Uint8Array | null>;
  /** Stops recording and drops the clip. */
  cancel(): void;
  /** The current input level, 0–1, for the meter. */
  level(): number;
  /** Present during live capture: slices 16 kHz mono WAV from `fromSample` up to now. */
  slice?(fromSample: number): LiveAudioSlice;
  /** Present during live capture: reports whether any speech arrived after `fromSample`. */
  hasSpeechSince?(fromSample: number): boolean;
}

async function toWav(blob: Blob): Promise<Uint8Array | null> {
  const data = await blob.arrayBuffer();
  if (!data.byteLength) return null;
  const ctx = new AudioContext();
  let decoded: AudioBuffer;
  try {
    decoded = await ctx.decodeAudioData(data);
  } finally {
    void ctx.close();
  }
  if (decoded.duration < MIN_SECONDS) return null;
  // One output channel: the offline graph downmixes a stereo microphone on the way.
  const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * DICTATION_SAMPLE_RATE), DICTATION_SAMPLE_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start();
  const samples = (await offline.startRendering()).getChannelData(0);
  if (peakOf(samples) < SILENCE_PEAK) return null;
  return encodeWav(samples, DICTATION_SAMPLE_RATE);
}

const AUDIO_CHUNK_MS = 100;
const CAPTURE_START_TIMEOUT_MS = 5000;

/** `start()` changes state synchronously, before the recorder has any encoded audio. */
function waitForAudio(recorder: MediaRecorder, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      recorder.removeEventListener('dataavailable', onData);
      recorder.removeEventListener('error', onFailure);
      recorder.removeEventListener('stop', onFailure);
      signal.removeEventListener('abort', onAbort);
    };
    const onData = (event: BlobEvent) => {
      if (!event.data.size || recorder.state !== 'recording') return;
      cleanup();
      resolve();
    };
    const onFailure = () => {
      cleanup();
      reject(new Error('The microphone opened but did not start recording audio. Check the microphone and try again.'));
    };
    const onAbort = () => {
      cleanup();
      reject(new DOMException('Microphone startup canceled.', 'AbortError'));
    };
    const timeout = setTimeout(onFailure, CAPTURE_START_TIMEOUT_MS);
    recorder.addEventListener('dataavailable', onData);
    recorder.addEventListener('error', onFailure);
    recorder.addEventListener('stop', onFailure);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      recorder.start(AUDIO_CHUNK_MS);
    } catch (e) {
      cleanup();
      reject(microphoneError(e));
    }
  });
}

export async function startRecording(signal: AbortSignal, options?: { live?: boolean }): Promise<Recording> {
  signal.throwIfAborted();
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('This window cannot use a microphone.');
  const deviceId = loadMicrophoneDeviceId();
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: {
      channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
      ...(deviceId ? { deviceId: { exact: deviceId } } : {})
    } });
  } catch (e) {
    const name = (e as { name?: string } | null)?.name;
    if (deviceId && (name === 'NotFoundError' || name === 'OverconstrainedError')) {
      throw new Error('The selected microphone is unavailable. Reconnect it or choose System default in Settings → Sound.');
    }
    throw microphoneError(e);
  }
  let released = false;
  let meter: AudioContext | undefined;
  let processor: ScriptProcessorNode | undefined;
  let mute: GainNode | undefined;
  const release = () => {
    if (released) return;
    released = true;
    if (processor) {
      processor.onaudioprocess = null;
      processor.disconnect();
      processor = undefined;
    }
    if (mute) {
      mute.disconnect();
      mute = undefined;
    }
    for (const track of stream.getTracks()) track.stop();
    if (meter) void meter.close();
  };
  try {
    // getUserMedia cannot be aborted. Release a stream that arrives after cancellation.
    signal.throwIfAborted();
    const recorder = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    meter = new AudioContext();
    const analyser = meter.createAnalyser();
    analyser.fftSize = 1024;
    const source = meter.createMediaStreamSource(stream);
    source.connect(analyser);
    let pcm: LivePcmBuffer | undefined;
    if (options?.live && typeof meter.createScriptProcessor === 'function' && typeof meter.createGain === 'function') {
      pcm = new LivePcmBuffer();
      processor = meter.createScriptProcessor(4096, 1, 1);
      mute = meter.createGain();
      mute.gain.value = 0;
      const sampleRate = meter.sampleRate || DICTATION_SAMPLE_RATE;
      processor.onaudioprocess = (event) => {
        if (!released && pcm) pcm.push(event.inputBuffer.getChannelData(0), sampleRate);
      };
      source.connect(processor);
      processor.connect(mute);
      mute.connect(meter.destination);
    }
    const frame = new Float32Array(analyser.fftSize);
    await waitForAudio(recorder, signal);
    return {
      level: () => {
        if (released) return 0;
        analyser.getFloatTimeDomainData(frame);
        let sum = 0;
        for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
        // Speech RMS sits around 0.02–0.2; stretch it so a normal voice fills most of the meter.
        return Math.min(1, Math.sqrt(sum / frame.length) * 6);
      },
      ...(pcm ? {
        slice: (fromSample: number) => pcm.sliceWav(fromSample),
        hasSpeechSince: (fromSample: number) => pcm.hasSpeechSince(fromSample)
      } : {}),
      stop: () =>
        new Promise<Uint8Array | null>((resolve, reject) => {
          recorder.onstop = () => {
            release();
            toWav(new Blob(chunks, { type: recorder.mimeType })).then(resolve, reject);
          };
          if (recorder.state === 'inactive') recorder.onstop(new Event('stop'));
          else recorder.stop();
        }),
      cancel: () => {
        recorder.onstop = null;
        if (recorder.state !== 'inactive') recorder.stop();
        release();
      }
    };
  } catch (e) {
    release();
    throw e;
  }
}
