import type { TranscriptItem } from '../../../../shared/types';
import type { RenderChunk } from '../../transcript-window';
import { groupTranscript } from './grouping';

/** Keep the closed prefix per view. Validate identities so rewrites and older-page loads are safe.
 * Only the most recent snapshot is retained; no revision chain can retain old streamed bodies. */
export function createTranscriptGrouper(): (items: TranscriptItem[], showThinking: boolean) => RenderChunk[] {
  let previous: TranscriptItem[] = [];
  let prefix: RenderChunk[] = [];
  let boundary = 0;
  let thinking = true;
  return (items, showThinking) => {
    let reusable = showThinking === thinking && items.length >= boundary;
    for (let i = 0; reusable && i < boundary; i++) reusable = items[i] === previous[i];
    if (!reusable) { boundary = 0; prefix = []; }

    // User rows start an independent stretch; turn rows must remain with the work whose
    // duration they annotate. Never split at an assistant row (it can absorb prior reasoning).
    let nextBoundary = 0;
    for (let i = items.length - 1; i >= 0; i--) {
      const kind = items[i]?.kind;
      if (kind === 'turn' || kind === 'user') {
        nextBoundary = kind === 'turn' ? i + 1 : i;
        break;
      }
    }
    if (nextBoundary < boundary) { boundary = 0; prefix = []; }
    if (nextBoundary > boundary) {
      prefix = prefix.concat(groupTranscript(items.slice(boundary, nextBoundary), showThinking));
    }
    boundary = nextBoundary;
    previous = items;
    thinking = showThinking;
    return prefix.concat(groupTranscript(items.slice(boundary), showThinking));
  };
}
