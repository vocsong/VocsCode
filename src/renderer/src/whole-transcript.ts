/** The whole conversation for views that count over all of it, while only its newest part is loaded. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { TranscriptItem } from '@shared/types';
import { invoke } from './api';
import { useStore } from './store';
import { recordTranscriptDelta } from './transcript-delta';

const EMPTY: TranscriptItem[] = [];

export interface WholeTranscript {
  /** The loaded part with an outline of everything before it, as far as that has arrived. */
  items: readonly TranscriptItem[];
  /** False while the transcript or the outline is still being read. */
  complete: boolean;
  error?: string;
}

export function useWholeTranscript(sessionId: string): WholeTranscript {
  const items = useStore((s) => s.transcripts[sessionId] ?? EMPTY);
  const loaded = useStore((s) => s.loaded[sessionId] === true);
  const partial = useStore((s) => loaded && (s.transcriptStarts[sessionId] ?? 0) > 0);
  const [outline, setOutline] = useState<{ sessionId: string; before: string; items: TranscriptItem[]; error?: string } | null>(null);
  const first = partial ? items.find((item) => !item.id.startsWith('local-'))?.id : undefined;
  const older = useMemo(() => {
    if (!first || outline?.sessionId !== sessionId) return null;
    if (outline.before === first) return outline.items;
    // More of it was loaded since: the outline ends where the loaded part now begins.
    const at = outline.items.findIndex((item) => item.id === first);
    return at < 0 ? null : outline.items.slice(0, at);
  }, [outline, first, sessionId]);
  const missing = first && !older ? first : undefined;
  useEffect(() => {
    if (!missing) return;
    let wanted = true;
    invoke('sessions:transcriptOutline', { id: sessionId, before: missing }).then(
      (read) => { if (wanted) setOutline({ sessionId, before: missing, items: read }); },
      (e: unknown) => { if (wanted) setOutline({ sessionId, before: missing, items: EMPTY, error: e instanceof Error ? e.message : String(e) }); }
    );
    return () => { wanted = false; };
  }, [missing, sessionId]);

  const last = useRef<{ older: TranscriptItem[]; items: readonly TranscriptItem[]; whole: TranscriptItem[] } | null>(null);
  const whole = useMemo(() => {
    if (!older?.length) return items;
    const joined = [...older, ...items];
    const before = last.current;
    if (before?.older === older) {
      // Only what changed at the end is counted again while an answer streams in.
      let same = 0;
      while (same < items.length && items[same] === before.items[same]) same++;
      recordTranscriptDelta(joined, before.whole, older.length + same);
    }
    last.current = { older, items, whole: joined };
    return joined;
  }, [older, items]);
  return { items: whole, complete: loaded && !missing, error: older ? outline?.error : undefined };
}
