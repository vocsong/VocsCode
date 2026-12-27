/** Watches work that can hang on something outside the app, such as a disk that never answers. */
import { commandEnded } from '../runtime';

/** Nothing moved for so long that the work was given up. Part of it may still be holding on. */
export class Stuck extends Error {}

/** How often it is looked at. Counting looks and not time, a PC that was asleep has not lost any. */
const LOOKS = 10;

/**
 * Slow work may take as long as it needs, as long as it says each time it got somewhere. Once it has
 * not for `ms`, whoever waits for it is let go, and the work must start nothing more. Each Git command
 * that ends counts: they have time limits of their own.
 */
export class Steps {
  private readonly over = new AbortController();
  readonly signal = this.over.signal;
  private quiet = 0;
  private paused = false;
  private what = 'starting';
  private readonly open: Promise<unknown>[] = [];

  constructor(private readonly ms: number) {}

  /** It got somewhere. */
  readonly moved = (): void => { this.quiet = 0; };

  /** What it does next. Throws once the work was given up, so nothing more is started. */
  next(what: string): void {
    this.signal.throwIfAborted();
    this.moved();
    this.what = what;
  }

  /** From here on it only waits for its turn, or for something that says nothing until it is done. */
  pause(): void { this.paused = true; }
  resume(): void { this.paused = false; this.moved(); }

  /** Settles with the work, or as soon as that is given up. */
  guard<T>(work: Promise<T>): Promise<T> {
    this.open.push(work);
    return Promise.race([work, new Promise<never>((_, reject) => {
      this.signal.addEventListener('abort', () => reject(this.signal.reason as Stuck), { once: true });
    })]);
  }

  async watch<T>(work: () => Promise<T>): Promise<T> {
    const timer = setInterval(() => {
      if (this.paused || ++this.quiet < LOOKS) return;
      const minutes = Math.round(this.ms / 60_000);
      this.over.abort(new Stuck(`It got stuck while ${this.what}: nothing moved for ${minutes > 1 ? `${minutes} minutes` : 'too long'}.`));
    }, this.ms / LOOKS);
    try { return await this.guard(commandEnded.run(this.moved, work)); } finally { clearInterval(timer); }
  }

  /** Once nothing of it is holding on any more. */
  async settled(): Promise<void> { await Promise.allSettled(this.open); }
}
