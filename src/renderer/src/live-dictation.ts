/**
 * Rolling-window live dictation controller over existing Whisper engines. Keeps at most one
 * transcription request in flight, commits phrases on natural speech pauses (carrying committed
 * words forward as Whisper's prompt), splits nonstop monologues at a bounded window cap with
 * overlap deduplication, and finalizes only the trailing uncommitted audio on stop.
 */
import { mergeTranscriptSegments, type DictationEngine } from '../../shared/dictation';
import { DICTATION_SAMPLE_RATE, type Recording } from './dictation';

const LOCAL_POLL_MS = 700;
const CLOUD_POLL_MS = 1800;
const MIN_NEW_SAMPLES = Math.round(0.35 * DICTATION_SAMPLE_RATE);
const CLOUD_MIN_CONTINUOUS_SAMPLES = Math.round(2.2 * DICTATION_SAMPLE_RATE);
const PAUSE_COMMIT_MS = 650;
const MAX_WINDOW_SAMPLES = 14 * DICTATION_SAMPLE_RATE;
const OVERLAP_SAMPLES = Math.round(0.4 * DICTATION_SAMPLE_RATE);
const PROMPT_CONTEXT_CHARS = 300;

export interface LiveDictationOptions {
  recording: Recording;
  engine: DictationEngine;
  transcribe: (wav: Uint8Array, prompt?: string) => Promise<string>;
  onUpdate: (fullText: string) => void;
  onError: (error: Error) => void;
  pollMs?: number;
}

export class LiveDictationSession {
  private committed = '';
  private pending = '';
  private windowStartSample = 0;
  private lastTranscribedSample = 0;
  /** True only when the current window shares overlapping audio with the committed prefix. */
  private hasOverlap = false;
  private inFlight: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private closed = false;
  private failed = false;

  constructor(private readonly opts: LiveDictationOptions) {}

  start(): void {
    if (this.closed || this.timer || !this.opts.recording.slice) return;
    const interval = this.opts.pollMs ?? (this.opts.engine === 'local' ? LOCAL_POLL_MS : CLOUD_POLL_MS);
    this.timer = setInterval(() => this.tick(), interval);
  }

  private clearTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private promptContext(): string | undefined {
    const tail = this.committed.trim().slice(-PROMPT_CONTEXT_CHARS);
    return tail || undefined;
  }

  private joinWithCommitted(segment: string): string {
    const tail = segment.trim();
    if (!tail) return this.committed;
    if (!this.committed) return tail;
    return this.hasOverlap ? mergeTranscriptSegments(this.committed, tail) : `${this.committed} ${tail}`;
  }

  private currentText(): string {
    return this.joinWithCommitted(this.pending);
  }

  private tick(): void {
    if (this.closed || this.failed || this.inFlight || !this.opts.recording.slice) return;
    const slice = this.opts.recording.slice(this.windowStartSample);
    const paused = slice.trailingSilenceMs >= PAUSE_COMMIT_MS;
    const newSamples = slice.endSample - this.lastTranscribedSample;

    if (newSamples < MIN_NEW_SAMPLES) {
      if (paused && this.pending) {
        this.committed = this.currentText();
        this.pending = '';
        this.windowStartSample = slice.endSample;
        this.lastTranscribedSample = slice.endSample;
        this.hasOverlap = false;
      }
      return;
    }

    if (!slice.wav) {
      if (paused && !this.pending) {
        this.windowStartSample = slice.endSample;
        this.hasOverlap = false;
      }
      return;
    }

    // On Cloud, prefer transcribing at speech pauses or longer intervals so rolling polls don't multiply calls.
    if (this.opts.engine === 'cloud' && !paused && slice.endSample - this.windowStartSample < CLOUD_MIN_CONTINUOUS_SAMPLES) {
      return;
    }

    const reqStart = this.windowStartSample;
    const reqEnd = slice.endSample;
    const prompt = this.promptContext();

    this.inFlight = this.opts
      .transcribe(slice.wav, prompt)
      .then((text) => {
        if (this.closed) return;
        const cleaned = text.trim();
        this.lastTranscribedSample = reqEnd;
        if (cleaned) {
          this.pending = cleaned;
          this.opts.onUpdate(this.currentText());
          if (paused) {
            this.committed = this.currentText();
            this.pending = '';
            this.windowStartSample = reqEnd;
            this.hasOverlap = false;
          } else if (reqEnd - reqStart >= MAX_WINDOW_SAMPLES) {
            this.committed = this.currentText();
            this.pending = '';
            this.windowStartSample = Math.max(reqStart, reqEnd - OVERLAP_SAMPLES);
            this.hasOverlap = true;
          }
        } else if (paused) {
          if (this.pending) {
            this.committed = this.currentText();
            this.pending = '';
          }
          this.windowStartSample = reqEnd;
          this.hasOverlap = false;
        } else if (reqEnd - reqStart >= MAX_WINDOW_SAMPLES) {
          // Bound window growth even when continuous background noise yields empty transcripts.
          if (this.pending) {
            this.committed = this.currentText();
            this.pending = '';
          }
          this.windowStartSample = Math.max(reqStart, reqEnd - OVERLAP_SAMPLES);
          this.hasOverlap = true;
        }
      })
      .catch((err) => {
        if (this.closed) return;
        this.failed = true;
        this.clearTimer();
        this.opts.onError(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        this.inFlight = null;
      });
  }

  /** Stops live polling, waits for any in-flight chunk, finalizes remaining tail speech, and returns the full transcript. */
  async finish(): Promise<{ text: string | null; hadError: boolean }> {
    this.clearTimer();
    if (this.inFlight) {
      await this.inFlight;
    }
    this.closed = true;

    const finalSlice = this.opts.recording.slice?.(this.windowStartSample);
    const hasTailSpeech = this.opts.recording.hasSpeechSince ? this.opts.recording.hasSpeechSince(this.lastTranscribedSample) : true;
    const batchWav = await this.opts.recording.stop();

    if (finalSlice) {
      const existing = this.currentText();
      // If a live tick failed earlier, try one recovery pass on stop (full clip when nothing landed
      // yet, or the uncommitted tail when earlier phrases are already in the draft) so a transient
      // glitch never drops the rest of the recording.
      if (this.failed) {
        const recoveryWav = !existing ? (batchWav ?? finalSlice.wav) : finalSlice.wav;
        if (recoveryWav) {
          try {
            const recovered = (await this.opts.transcribe(recoveryWav, existing ? this.promptContext() : undefined)).trim();
            const combined = existing ? this.joinWithCommitted(recovered || this.pending) : recovered;
            return { text: combined || existing || null, hadError: !combined && !existing };
          } catch {
            // The earlier tick already surfaced the error toast; keep any text captured before it.
            return { text: existing || null, hadError: true };
          }
        }
        return { text: existing || null, hadError: !existing };
      }

      const finalWav = finalSlice.wav;
      const needsFinal =
        finalWav !== null &&
        ((finalSlice.endSample > this.lastTranscribedSample && hasTailSpeech) || !existing);
      if (needsFinal && finalWav) {
        const finalTail = (await this.opts.transcribe(finalWav, this.promptContext())).trim();
        const combined = this.joinWithCommitted(finalTail || this.pending);
        return { text: combined || null, hadError: false };
      }
      return { text: existing || null, hadError: false };
    }

    if (!batchWav) return { text: null, hadError: this.failed };
    const text = (await this.opts.transcribe(batchWav)).trim();
    return { text: text || null, hadError: false };
  }

  cancel(): void {
    this.closed = true;
    this.clearTimer();
    this.opts.recording.cancel();
  }
}
