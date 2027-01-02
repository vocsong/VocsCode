/**
 * What a bot's own chat shows of its transcript: messages, cards, questions and problems. Steps,
 * reasoning and app-written messages stay in the transcript and under Show details. When it isn't
 * certain that a text is only a remark on the way to the answer, it is shown.
 */
import { isLateNote } from '@shared/bots';
import type { SessionMeta, TranscriptItem } from '@shared/types';
import { readUsageLimit, usageLimitOf } from '@shared/usage-limit';
import { findCachedTranscriptAncestor } from '../../transcript-delta';
import type { RenderChunk } from '../../transcript-window';
import { isThinkingOnly, linkChunks, type ToolItem } from './grouping';

type User = Extract<TranscriptItem, { kind: 'user' }>;
type Assistant = Extract<TranscriptItem, { kind: 'assistant' }>;
type Turn = Extract<TranscriptItem, { kind: 'turn' }>;
type Info = Extract<TranscriptItem, { kind: 'info' }>;

/** An update, a check-in, a schedule or a follow-up: the app sent it, so it is nobody's message. */
export const isAppWritten = (item: User): boolean => !!item.bot || !!item.routine || !!item.origin;

const LEAD_IN = /^(?:(?:ok|okay|sure|right|alright|got it|great|good|thanks|first|now|next)[,.!]?\s+)*/i;
/** Only words about what comes next. "Checking the logs." can answer "What are you doing?". */
const SAYS_NEXT = /^(?:i['’]ll|i will|let me|i['’]m going to|i am going to)\b/i;
const LOOKING = new RegExp(`${SAYS_NEXT.source}\\s+(?:(?:first|now|also|quickly|just)\\s+)*(?:check|look|read|see|find|search|verify|inspect|explore|fetch|review|dig|go through|take a (?:quick |closer )?look|have a (?:quick |closer )?look)\\b`, 'i');
/** Any of these can carry a fact, a condition, a promise or a question. */
const SAYS_MORE = /[,;:?!—–\n\d]|\.\s|\b(?:is|are|was|were|isn['’]t|has|have|had|can['’]t|won['’]t|don['’]t|not|no|and|or|but|because|since|so|if|when|once|after|before|until|unless|then|which|without|while|instead|only|never|always|keep|every|each|again|often|regularly|soon|later|back|you|to(?:day|night|morrow)|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|(?:hour|day|night|week|month)(?:s|ly)?|daily|noon|midnight|minutes?|mornings?|evenings?|afternoons?)\b/i;

/** "I'll check the logs." and nothing else. English only: in any other language the text just stays. */
export function announcesALook(text: string): boolean {
  const said = text.trim().replace(LEAD_IN, '');
  if (said.length > 140 || !LOOKING.test(said)) return false;
  return !SAYS_MORE.test(said.replace(/`[^`\n]*`/g, '').replace(LOOKING, '').replace(/[.:…]+$/, ''));
}

/** Text on its way that can still become an announcement. */
function undecided(text: string): boolean {
  const said = text.trim().replace(LEAD_IN, '');
  // Neither an open code span nor the start of a word says anything yet.
  const whole = said.replace(/`[^`\n]*(?:`|$)/g, '').replace(SAYS_NEXT, '').replace(/[\w'’]+$/, '');
  return said.length < 24 || said.length <= 140 && SAYS_NEXT.test(said) && !SAYS_MORE.test(whole);
}

const looks = new WeakMap<Assistant, boolean>();
function announces(item: Assistant): boolean {
  const known = looks.get(item);
  if (known !== undefined) return known;
  const found = announcesALook(item.text);
  looks.set(item, found);
  return found;
}

const isProse = (item: TranscriptItem | undefined): item is Assistant => item?.kind === 'assistant' && !isThinkingOnly(item);
/** What a bot can look with. Anything else after "I'll check…" was more than a look. */
const LOOKS = new Set(['list_jobs', 'read_job', 'project_status']);
const isLook = (tool: ToolItem): boolean => tool.hint === 'read' || tool.hint === 'search' || tool.hint === 'fetch' || LOOKS.has(shortName(tool)) || isWebSearch(tool);
const isError = (item: TranscriptItem): item is Info => item.kind === 'info' && item.level === 'error';
const isQuestion = (item: Extract<TranscriptItem, { kind: 'approval' }>): boolean => item.request.kind === 'question' || !!item.request.questions?.length;
const shortName = (tool: ToolItem): string => tool.name.split(/__|[./:]/).at(-1) ?? tool.name;
const isWebSearch = (tool: ToolItem): boolean => /web.?search/i.test(shortName(tool));
/** Warnings about the machinery. Any other warning may be about a message that never arrived, so it shows. */
const ROUTINE_WARNING = /^Retrying \(|auto-denied by the harness|context compaction|fast-mode pricing/i;
/** Trouble next to the work, not with it: once the bot has answered, it ended nothing. */
const SIDE_ERROR = /^(?:Extension error \(|(?:auto-?|automatic )?(?:context )?compaction\b)/i;
/** The app turned the request down because the work was over; nobody declined it. */
const CALLED_OFF = /^(?:Interrupted|Session stopped|Subagent stopped|Session gone|Session runtime is no longer current)$/;
/** An abort is your doing only in a turn that you stopped, or when the text says so. */
const stoppedByHand = (text: string, status: Turn['status']): boolean =>
  /(?:interrupted|cancell?ed|aborted) by (?:the )?user/i.test(text) || status === 'interrupted' && /\babort(?:ed)?\b/i.test(text) && !/time/i.test(text);

// ---- problems -----------------------------------------------------------------------------------

/** A status number, not just any number: at the start, or named as one. */
const code = (digits: string): string => `(?:^|\\(|\\b(?:status|code|error|http|response)\\W{0,3}(?:code\\W{0,3})?)${digits}\\b`;
const PROBLEMS: readonly [RegExp, (harness: string) => string][] = [
  [new RegExp(`not (?:logged|signed) in|log ?in again|sign ?in again|/login|${code('40[13]')}|unauthori[sz]ed|authentication|invalid (?:x-)?api.?key|oauth`, 'i'), (harness) => `${harness} couldn’t sign in. Check its sign-in or key, then try again.`],
  [/\bimages?\b.*(?:exceed|too (?:large|big)|dimension|maximum)|(?:exceed|too (?:large|big)).*\bimages?\b/i, () => 'A picture in this chat is too large to send. Try a smaller one.'],
  [/prompt is too long|context (?:length|window|limit)|too many tokens|maximum context/i, () => 'This conversation has grown too long. Start fresh under Memory to carry on.'],
  [/(?:usage|content) policy|safety (?:filter|system)|content.?filter/i, () => 'The model declined to answer this. Try asking in another way.'],
  [new RegExp(`${code('429')}|rate.?limit|too many requests`, 'i'), () => 'Too many requests right now. Try again in a minute.'],
  [new RegExp(`${code('5\\d\\d')}|overloaded|internal server error|service unavailable|bad gateway`, 'i'), () => 'The model is overloaded right now. Try again in a moment.'],
  [/ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|network|connection (?:error|refused|reset)|timed? ?out/i, () => 'Couldn’t reach the model. Check your connection and try again.'],
  [/process (?:ended|exited|closed)|exited with|exit code|crashed/i, (harness) => `${harness} stopped unexpectedly. Try again.`],
  [/\babort(?:ed)?\b/i, () => 'This was cut off before it was finished. Try again.']
];

/** The error itself, without the names the app and the harness put before it. */
const withoutLabels = (text: string): string =>
  text.replace(/^(?:(?:Failed to start harness|Turn failed|success|error_\w+|Error|API Error|(?:auto-?)?compaction failed|Extension error \([^)]*\))(?::\s*|$))+/i, '').trim();

/** One plain sentence for an error; the original stays under Show details. */
export function plainProblem(text: string, harness: string): string {
  const starting = /^Failed to start harness:/i.test(text);
  const bare = withoutLabels(text);
  const [line = ''] = bare.split('\n');
  const first = /^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;
  const plain = first.length > 0 && first.length <= 140 && /^[A-Z]/.test(first) && !/[{}<>\\|]|https?:|\w\/\w|\b\w*(?:Error|Exception)\b|\b[A-Z]{2,}_|\bE[A-Z]{4,}\b|\b[45]\d\d\b/.test(first);
  // A usage limit says when it resets, which no sentence of ours can.
  if (first.length <= 140 && /^[^{}<>|]*\blimit\b[^{}<>|]*\breset/i.test(first)) return ended(first);
  const known = PROBLEMS.find(([pattern]) => pattern.test(bare))?.[1](harness);
  if (known) return known;
  if (/usage limit|quota|billing|credit/i.test(bare) && !plain) return 'The usage limit for this model is reached. Try again later.';
  if (plain) return ended(first);
  return starting ? `${harness} couldn’t start. Check its setup in Settings.` : `Something went wrong. ${bare ? 'Show details has the full error' : 'Try again'}.`;
}

/** A turn a usage limit refused went wrong in no way. Whether and when it is picked up again is said above the composer. */
const PAUSED = 'The usage limit was reached, so this was not finished.';

const ended = (sentence: string): string => /[.!?]$/.test(sentence) ? sentence : `${sentence}.`;

/** The error that says most: one we can put in plain words, else the last. */
const pickProblem = (texts: readonly string[]): string => texts.findLast((text) => PROBLEMS.some(([pattern]) => pattern.test(withoutLabels(text)))) ?? texts.at(-1) ?? '';

// ---- one turn -----------------------------------------------------------------------------------

type Note = Extract<RenderChunk, { kind: 'note' }>;

/** Adds what one turn shows to `out`. `end` is its turn row; `live` says the bot is still at it. */
function showTurn(items: readonly TranscriptItem[], end: Turn | undefined, live: boolean, out: RenderChunk[]): void {
  // A message that waits is written down in the middle of the turn before its own, and a stopped
  // turn can lack its row. So nothing is ever hidden on the strength of what follows a message.
  const stretches: TranscriptItem[][] = [];
  for (const item of items) {
    const current = stretches.at(-1);
    if (item.kind === 'user' || !current) stretches.push([item]);
    else current.push(item);
  }
  let replied = false;
  let problem = false;
  stretches.forEach((stretch, index) => {
    const last = index === stretches.length - 1;
    const shown = showStretch(stretch, { end: last ? end : undefined, over: !!end, live: live && last, out });
    replied ||= shown.replied;
    problem ||= shown.problem;
  });
  if (!end || replied || problem || !(end.status === 'interrupted' || end.status === 'failed')) return;
  // Someone who wrote again has moved on, and a turn nobody asked for can end without a word.
  const opener = stretches[0]?.[0];
  if (stretches.length > 1 || opener?.kind === 'user' && isAppWritten(opener)) return;
  out.push({ kind: 'note', id: end.id, tone: 'stopped', text: 'Stopped' });
}

function showStretch(items: readonly TranscriptItem[], { end, over, live, out }: { end: Turn | undefined; over: boolean; live: boolean; out: RenderChunk[] }): { replied: boolean; problem: boolean } {
  const opener = items[0]?.kind === 'user' ? items[0] : undefined;
  const quiet = !!opener && isAppWritten(opener);
  const silent = quiet && items.some((item) => item.kind === 'tool' && item.status === 'done' && shortName(item) === 'nothing_to_report');
  const command = !!opener && !isAppWritten(opener) && opener.text.trimStart().startsWith('/');
  const failure = end?.status === 'failed' && !stoppedByHand(end.error ?? '', end.status) ? end.error ?? '' : undefined;
  const limit = failure === undefined || !end ? undefined : usageLimitOf(end);
  const isRemark = (item: Assistant, at: number): boolean => {
    if (item.phase === 'commentary') return true;
    if (item.phase === 'plan' || !announces(item)) return false;
    // Finding a tool, or asking to use it, comes between the word and the look.
    const next = items.slice(at + 1).find((other) => !isThinkingOnly(other) && other.kind !== 'approval' && !(other.kind === 'tool' && shortName(other) === 'ToolSearch'));
    return next ? next.kind === 'tool' && isLook(next) : live;
  };
  // Backwards, because whether a remark may go depends on an answer after it.
  const shown = new Set<TranscriptItem>();
  let answered = false;
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at];
    if (!isProse(item) || silent) continue;
    // Claude Code also writes the error down as if the bot had said it.
    if (failure !== undefined && item.text.trim().length > 12 && (failure.includes(item.text.trim()) || limit && item.text.length < 400 && readUsageLimit(item.text, item.ts))) continue;
    const remark = isRemark(item, at);
    if (remark && (answered || live)) continue;
    // The first words can't tell yet whether this is a remark.
    if (live && item.streaming && at === items.length - 1 && undecided(item.text)) continue;
    // Nobody asked, so the bot may still turn out to have nothing to say.
    if (live && quiet && !items.slice(at + 1).some((other) => showItem(other, false))) continue;
    shown.add(item);
    if (!remark) answered = true;
  }

  const errors = items.filter(isError).filter((error) => !(end && (stoppedByHand(error.text, end.status) || end.status === 'completed' && (silent || answered && SIDE_ERROR.test(error.text)))));
  let problem = false;
  const addProblem = (id: string, text: string) => {
    problem = true;
    const before = out.at(-1);
    // An update that can't be delivered is tried again, and again: say it once.
    if (before?.kind === 'note' && before.tone === 'problem' && plainProblem(before.text, '') === plainProblem(text, '')) return;
    out.push({ kind: 'note', id, tone: 'problem', text });
  };
  let reply: Extract<RenderChunk, { kind: 'reply' }> | undefined;
  let seenProse = 0;
  for (const item of items) {
    if (isProse(item)) {
      if (!shown.has(item)) continue;
      seenProse++;
      if (reply) reply.parts.push(item);
      else out.push(reply = { kind: 'reply', id: item.id, parts: [item] });
      continue;
    }
    if (isError(item)) {
      // Said where the work ended. One the bot got past, and answered after, ended nothing.
      if (live || failure !== undefined || item !== errors.at(-1) || over && end?.status !== 'interrupted' && seenProse < shown.size) continue;
      addProblem(item.id, pickProblem(errors.map((error) => error.text)));
      reply = undefined;
      continue;
    }
    const chunk = showItem(item, command && !answered);
    if (!chunk) continue;
    reply = undefined;
    out.push(chunk);
  }
  if (end && limit) {
    problem = true;
    const before = out.at(-1);
    if (before?.kind !== 'note' || before.tone !== 'paused') out.push({ kind: 'note', id: end.id, tone: 'paused', text: PAUSED });
  } else if (end && failure !== undefined) addProblem(end.id, pickProblem([...errors.map((error) => error.text), failure]));
  return { replied: answered, problem };
}

/** Everything that is neither the bot's words nor an error. */
function showItem(item: TranscriptItem, answersCommand: boolean): RenderChunk | undefined {
  switch (item.kind) {
    case 'user':
      return isAppWritten(item) ? undefined : { kind: 'single', item };
    case 'approval': {
      if (!item.decision || isQuestion(item)) return { kind: 'single', item };
      // The decision stays on record in a few words; a request that was called off asked nothing.
      const kind = item.request.options.find((option) => option.id === item.decision?.optionId)?.kind ?? item.decision.optionId;
      if (/cancel/.test(kind) || CALLED_OFF.test(item.decision.note ?? '')) return;
      return { kind: 'note', id: item.id, tone: 'decided', text: `${/deny|reject/.test(kind) ? 'You declined' : 'You allowed'}: ${item.request.title}` } satisfies Note;
    }
    case 'info':
      if (item.botJob || item.botSuggestion || item.botDecision || item.mergeRequest || item.id.startsWith('local-') || isLateNote(item.text)) return { kind: 'single', item };
      if (item.level === 'warn') return ROUTINE_WARNING.test(item.text) ? undefined : { kind: 'single', item };
      return answersCommand ? { kind: 'single', item } : undefined;
    default:
      return undefined;
  }
}

// ---- the whole chat -----------------------------------------------------------------------------

interface Finished {
  /** Rows of the turns that are over. */
  chunks: RenderChunk[];
  /** Where each turn after a turn row starts, in items and in `chunks`. */
  starts: { item: number; chunk: number }[];
  /** The rows last given out for this list, so offsets of unchanged rows can be kept. */
  given?: RenderChunk[];
}

const finished = new WeakMap<readonly TranscriptItem[], Finished>();

/** Rows of a bot's chat. Turns that are over are not looked at again while the live one streams. */
export function groupBotChat(items: readonly TranscriptItem[], live: boolean): RenderChunk[] {
  const known = finished.get(items);
  const ancestor = known ? null : findCachedTranscriptAncestor(items, (list) => finished.get(list));
  const start = ancestor?.cached.starts.findLast(({ item }) => item <= ancestor.minChangedIndex);
  const state: Finished = known ?? {
    chunks: start && ancestor ? ancestor.cached.chunks.slice(0, start.chunk) : [],
    starts: start && ancestor ? ancestor.cached.starts.slice(0, ancestor.cached.starts.indexOf(start) + 1) : []
  };
  if (!known) {
    let from = start?.item ?? 0;
    for (let at = from; at < items.length; at++) {
      const item = items[at];
      if (item?.kind !== 'turn') continue;
      showTurn(items.slice(from, at), item, false, state.chunks);
      from = at + 1;
      state.starts.push({ item: from, chunk: state.chunks.length });
    }
    finished.set(items, state);
  }
  const chunks = [...state.chunks];
  showTurn(items.slice(state.starts.at(-1)?.item ?? 0), undefined, live, chunks);
  const previous = known?.given ?? ancestor?.cached.given;
  if (previous) linkChunks(chunks, previous, known ? state.chunks.length : start?.chunk ?? 0);
  state.given = chunks;
  return chunks;
}

/** Whether the row a search result points to is on screen in this view. */
export const showsItem = (chunks: readonly RenderChunk[], id: string): boolean => chunks.some((chunk) =>
  chunk.kind === 'single' ? chunk.item.id === id : chunk.kind === 'reply' ? chunk.parts.some((part) => part.id === id) : chunk.kind === 'note' && chunk.id === id);

/** Rows that came after the item with this id. */
export function rowsAfter(items: readonly TranscriptItem[], chunks: readonly RenderChunk[], id: string): number {
  const newer = new Set<string>();
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at];
    if (!item || item.id === id) break;
    newer.add(item.id);
  }
  let rows = 0;
  for (let at = chunks.length - 1; at >= 0; at--, rows++) {
    const chunk = chunks[at];
    // A reply that has gained a part since counts, though it began before.
    if (!chunk || !newer.has(chunk.kind === 'single' ? chunk.item.id : chunk.kind === 'reply' ? chunk.parts.at(-1)?.id ?? chunk.id : chunk.id)) break;
  }
  return rows;
}

// ---- the status line ----------------------------------------------------------------------------

const BOT_TOOLS: Record<string, string> = {
  start_job: 'Starting a job…', add_session: 'Starting a job…', message_job: 'Passing it on…', list_jobs: 'Checking on its jobs…', read_job: 'Checking on a job…',
  stop_job: 'Stopping a job…', request_merge: 'Getting the merge ready…', finish_job: 'Wrapping up a job…', project_status: 'Checking the project…',
  remember: 'Making a note…', forget: 'Making a note…', follow_up: 'Setting a reminder…', schedule: 'Setting a reminder…', suggest: 'Writing a suggestion…'
};

function doing(tool: ToolItem): string {
  const own = BOT_TOOLS[shortName(tool)];
  if (own) return own;
  if (isWebSearch(tool)) return 'Searching the web…';
  switch (tool.hint) {
    case 'read': return 'Reading files…';
    case 'search': return 'Looking through files…';
    case 'fetch': return 'Reading a web page…';
    case 'agent': return 'Looking into it…';
    case 'execute':
    case 'edit': return 'Working on it…';
    default: return 'Thinking…';
  }
}

/** The bot's words, while nothing has come after them yet. */
export function repliedLast(items: readonly TranscriptItem[], chunks: readonly RenderChunk[]): Assistant | undefined {
  const row = chunks.at(-1);
  const part = row?.kind === 'reply' ? row.parts.at(-1) : undefined;
  return part && part === items.at(-1) ? part : undefined;
}

/** What the bot is doing right now, in plain words; empty while its reply is being written or it does nothing. */
export function botStatus(items: readonly TranscriptItem[], chunks: readonly RenderChunk[], status: string, background: boolean): string {
  if (status === 'starting') return 'Getting ready…';
  if (status !== 'running') return background && status !== 'awaiting' ? 'Still busy in the background…' : '';
  if (repliedLast(items, chunks)?.streaming) return '';
  let done: ToolItem | undefined;
  for (let at = items.length - 1; at >= 0; at--) {
    const item = items[at];
    if (item?.kind === 'tool') {
      if (item.status === 'running') return doing(item);
      done ??= item;
    } else if (item?.kind === 'info' && item.level === 'warn' && item.text.startsWith('Retrying (')) return 'Trying again…';
    else if (item?.kind !== 'plan' && item?.kind !== 'info') break;
  }
  // What it set going has a card or a place among its jobs by now, and speaks for itself there.
  return done && (isLook(done) || !BOT_TOOLS[shortName(done)]) ? doing(done) : 'Thinking…';
}

/** What every chat says while its context is compacted; empty otherwise. */
export const compactionStatus = ({ compacting }: Pick<SessionMeta, 'compacting'>): string =>
  compacting ? `Making room: summarising older messages. This can take a few minutes.${compacting.waiting ? ' Your message will be sent when this is done.' : ''}` : '';
