/** Rows that only a bot's own chat has: its reply, a short note, and the line that says what it is doing. */
import { useContext, useEffect, useRef, useState } from 'react';
import type { TranscriptItem } from '@shared/types';
import { useStore } from '../../store';
import { useBots } from '../../store/bots';
import type { RenderChunk } from '../../transcript-window';
import { plainProblem } from '../transcript/bot-chat';
import { AssistantMessage } from '../transcript/MessageViews';
import { Stamp, TranscriptSessionContext, type OnImageExpand } from '../transcript/shared';
import { Icon, Spinner } from '../ui';
import './bots.css';

/** Everything the bot said in one go reads as one message, with one time and one copy button. */
export function BotReply({ parts, sessionId, onImageExpand }: { parts: Extract<TranscriptItem, { kind: 'assistant' }>[]; sessionId: string; onImageExpand: OnImageExpand }) {
  const last = parts.at(-1);
  const copy = async () => {
    const { toast } = useStore.getState();
    try {
      await navigator.clipboard.writeText(parts.map((part) => part.text).join('\n\n'));
      toast('Response copied', 'success');
    } catch {
      toast('Could not copy response', 'error');
    }
  };
  return (
    <div className="bot-reply" data-testid="bot-reply">
      {parts.map((part) => <div key={part.id} data-item-id={part.id}><AssistantMessage item={part} sessionId={sessionId} showThinking={false} onImageExpand={onImageExpand} bare /></div>)}
      {/* There from the first word, so nothing moves when the reply is complete. */}
      <div className="msg-foot">
        {last && !last.streaming && <>
          <button type="button" className="msg-action msg-copy-response" title="Copy response" aria-label="Copy response" onClick={() => void copy()}><Icon name="copy" size={14} /></button>
          <Stamp ts={last.ts} className="msg-foot-stamp" />
        </>}
      </div>
    </div>
  );
}

export function BotNote({ chunk }: { chunk: Extract<RenderChunk, { kind: 'note' }> }) {
  const harness = useContext(TranscriptSessionContext)?.harness ?? 'The harness';
  return (
    <div className="bot-note" data-item-id={chunk.id} data-tone={chunk.tone} data-testid={`bot-${chunk.tone}`}>
      {chunk.tone === 'problem' && <Icon name="alert" size={13} />}
      {chunk.tone === 'paused' && <Icon name="pause" size={12} />}
      <span>{chunk.tone === 'problem' ? plainProblem(chunk.text, harness) : chunk.text}</span>
    </div>
  );
}

/** How long one wording stays at least, so quick steps don't flicker past. */
const STEADY_MS = 900;
/** How long the line waits after a reply, so it doesn't flash up between the last word and the end of the turn. */
const RETURN_MS = 600;

function useSteady(text: string): string {
  const [shown, setShown] = useState(text);
  const since = useRef(0);
  useEffect(() => {
    if (text === shown) return;
    const wait = text && shown ? Math.max(0, STEADY_MS - (Date.now() - since.current)) : 0;
    const timer = setTimeout(() => { since.current = Date.now(); setShown(text); }, wait);
    return () => clearTimeout(timer);
  }, [text, shown]);
  // Gone at once: the reply that takes its place is there already.
  return text && (shown || text);
}

/**
 * The one line that says what the bot is doing. Its place is always kept, so the chat doesn't move when
 * it comes and goes. `replied` is the reply it would stand under, if nothing has come after that yet.
 * Screen readers hear that the bot started, not every change of wording. `compacting` goes before everything else.
 */
export function BotStatus({ text, name, working, compacting, replied: last }: { text: string; name: string; working: boolean; compacting?: string; replied?: { id: string; streaming?: boolean } }) {
  const replied = last && !last.streaming ? last.id : undefined;
  const steady = useSteady(compacting || text);
  const [waited, setWaited] = useState(replied);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(replied), RETURN_MS);
    return () => clearTimeout(timer);
  }, [replied]);
  const shown = !replied || replied === waited ? steady : '';
  return (
    <div className="bot-status">
      <span className="bot-status-spoken" role="status">{compacting || (working ? `${name} is working` : '')}</span>
      {shown && <span className="bot-status-line" data-testid="bot-status"><Spinner size={12} /> {shown}</span>}
    </div>
  );
}

/** Whether a session is drawn as a plain chat: a bot's own conversation, unless its details are on. */
export function usePlainChat(session: { bot?: { role: string } }): boolean {
  const details = useBots((s) => s.details);
  return session.bot?.role === 'chat' && !details;
}
