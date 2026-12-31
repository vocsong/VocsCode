/**
 * Throttled markdown rendering for a streaming transcript message. Parsing the whole growing
 * reply every animation frame is quadratic; while a message streams we re-parse at most every
 * 100ms and always parse once more when the stream finishes.
 */
import { useEffect, useRef, useState } from 'react';
import { renderMarkdown } from './markdown';

export const STREAM_MARKDOWN_INTERVAL_MS = 100;

export function useStreamingMarkdown(text: string, streaming: boolean | undefined, githubRepo?: string, idScope?: string): string {
  const [html, setHtml] = useState(() => renderMarkdown(text, { fileLinks: true, cache: !streaming, githubRepo, idScope }));
  const last = useRef<{ text: string; streaming: boolean; githubRepo: string | undefined; at: number | null }>({
    text, streaming: !!streaming, githubRepo, at: null
  });
  useEffect(() => {
    const now = Date.now();
    if (last.current.at === null) last.current.at = now;
    // Completion or a newly resolved repo slug must refresh the HTML immediately.
    if (last.current.text === text && last.current.streaming === !!streaming && last.current.githubRepo === githubRepo) return;
    // Streaming text arrives faster than the interval: wait out the remainder of the window and
    // parse the latest text then. A finished message parses immediately.
    const dueIn = streaming && last.current.githubRepo === githubRepo ? Math.max(0, STREAM_MARKDOWN_INTERVAL_MS - (now - last.current.at)) : 0;
    if (dueIn === 0) {
      last.current = { text, streaming: !!streaming, githubRepo, at: Date.now() };
      setHtml(renderMarkdown(text, { fileLinks: true, cache: !streaming, githubRepo, idScope }));
      return;
    }
    const t = setTimeout(() => {
      last.current = { text, streaming: !!streaming, githubRepo, at: Date.now() };
      setHtml(renderMarkdown(text, { fileLinks: true, cache: !streaming, githubRepo, idScope }));
    }, dueIn);
    return () => clearTimeout(t);
  }, [text, streaming, githubRepo, idScope]);
  return html;
}
