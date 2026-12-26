/**
 * What the user has said about merging one job, read only from what they typed in the bot's chat.
 * Only a sentence that plainly tells the bot to merge this very job counts. Anything less clear
 * counts for nothing, which costs one click on a card; reading too much into it would merge
 * something nobody asked for.
 */
import type { BotJob } from '../../shared/bots';
import type { TranscriptItem } from '../../shared/types';

type Typed = Extract<TranscriptItem, { kind: 'user' }>;

const MENTIONS = /\bmerg(?:e|es|ed|ing)\b|\b(?:ship|land) it\b/g;
const REFUSES = /\b(?:don't|dont|do not|can't|cannot|won't|shouldn't|mustn't|never|not|no|without|hold|wait|pause|stop|cancel|abort|skip|avoid|delay|postpone)\b/;
/** "Wait." or "Hold off until I've tried it": once a merge is on its way, they stop it without saying "merge". */
const HOLDS = new RegExp([
  String.raw`^(?:(?:oh|ah|uh|hm+|actually|sorry|but|and|ok|okay|no|please)\b[,. ]*)*(?:`,
  [
    String.raw`(?:(?:let's |(?:can|could|would) you (?:please )?)?(?:wait|hang on|pause|hold (?:on|off|it|that)))\b(?! times?\b| for (?:the |all |its )*(?:checks?|tests?|ci|builds?)\b)`,
    String.raw`(?:(?:(?:i'm|it's|that's|this is) )?not (?:yet|now|today|sure|ready|done|finished|right|good|ok|okay)|never ?mind|nvm|on second thoughts?|(?:one|give me (?:a|one)) (?:sec|second|moment|minute|bit|day))\b`,
    String.raw`(?:i(?:'ve)? )?changed my mind\b`, String.raw`let me (?:check|look|try|test|see|think)\b`, String.raw`(?:let me|i'll|i'd|i want|i need)\b.*\bfirst\b`,
    String.raw`(?:leave|keep) (?:it|this|that|the (?:pr|pull request)) (?:open|alone|for now)\b`, String.raw`(?:(?:stop|cancel|abort|hold)(?: (?:it|that|this|everything))?|(?:don'?t|do not)(?: (?:do|proceed|continue|go ahead)(?: with)?(?: (?:it|that))?)?|no(?:pe)?)(?:,? (?:please|now|for now|here|thanks))*[,.!; ]*$`
  ].join('|'),
  ')'
].join(''));
/** "Don't merge anything else" leaves this one alone, when that is all it says. */
const REFUSES_OTHERS = /\bmerg(?:e|ing) (?:anything else|(?:any |the )?others?\b)/;

/**
 * A whole command and nothing more: "merge it", "ok, please merge 12", "merge both once the checks
 * pass". The app waits for checks anyway, so that one condition is met by the time it merges. Any
 * word this doesn't know may be a condition, another object or another meaning.
 */
const COMMAND = new RegExp([
  String.raw`^(?:(?:yes|yep|yup|yeah|sure|ok|okay|great|good|fine|perfect|awesome|cool|lgtm|nice|please|just|now|then|also|you can|you may|go ahead and|feel free to|(?:ok|okay|good|fine|safe) to)\b[,!]? *)*`,
  String.raw`(?:(?:ship|land) it|merge(?: (?:it|this|that|(?:this|that) one|them|both|all|everything|(?:all|both|each) of them|(?:the |this |that )?(?:pr|pull request|job)|(?:(?:the )?(?:pr|pull request) )?#?\d+))?)`,
  String.raw`(?:,? (?:once|when|after|as soon as|if)(?: (?:(?:the |all |all the |its )?(?:checks?|tests?|ci|builds?)|it|they|everything)(?: is| are| has| have|'s|'re)?(?: all)?)? (?:pass(?:es|ed)?|green|ready|done|finished|complete))?`,
  String.raw`(?:,? (?:and|then|and then) (?:clean|tidy) (?:it |everything |this )?up)?`,
  String.raw`(?:[, ]+(?:please|pls|thanks|thank you|now|too|as well|right away|already|only|then|for me))*[.!;]*$`
].join(''));
const PLURAL = /\b(?:both|all|everything|them)\b/;
/** Before the command, these make it a condition, a question or a maybe. */
const CONDITIONAL = /\b(?:if|unless|until|till|before|after|when|once|soon|first|later|tomorrow|tonight|(?:mon|tues|wednes|thurs|fri|satur|sun)day|provided|assuming|whether|ask|let|show|tell|approv(?:al|es?)|should|could|would|might|maybe|perhaps|explain|how|why|what)\b/;
/** Before "and merge it", these say who will do it, or who goes first. */
const SOMEONE = /\b(?:i|i'll|i'd|i've|i'm|we|we'll|we'd|we've|we're|he|she|they|someone|somebody|will|(?<!you )can|let's)\b/;

/** The command in a sentence, if it has one: all of it, or what follows a comma or an "and". */
function commandIn(sentence: string): string | undefined {
  if (COMMAND.test(sentence)) return sentence;
  for (const boundary of sentence.matchAll(/[,;:–—]\s*(?:and |then |so )?|\b(?:and|then) /g)) {
    const at = boundary.index + boundary[0].length;
    const [head, rest] = [sentence.slice(0, boundary.index), sentence.slice(at)];
    if (!COMMAND.test(rest) || CONDITIONAL.test(head)) continue;
    if (/\b(?:and|then) $/.test(boundary[0]) && SOMEONE.test(head.split(/[,;:–—]/).at(-1) ?? '')) continue;
    return rest;
  }
  return undefined;
}

export const normal = (text: string): string => text.replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();

const typed = (item: TranscriptItem): item is Typed => item.kind === 'user' && !item.bot && !item.routine && !item.origin;

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const holds = (text: string, words: string): boolean => new RegExp(`(?:^|\\W)${escaped(words)}(?:$|\\W)`).test(text);

/** `loosely`: enough to say a sentence is about another job. A one-word title, such as "Tests", can turn up in any sentence. */
function names(text: string, job: BotJob, loosely = false): boolean {
  const title = normal(job.title);
  const number = job.pr && new RegExp(`(?:#|\\bpr |\\bpull request |\\bmerge )#?${job.pr.number}\\b`);
  return holds(text, job.id) || (loosely || title.includes(' ')) && holds(text, title) || !!number?.test(text);
}

export interface MergeWords {
  /** Sentences that told the bot to merge this job, since it was last told not to. */
  told: readonly string[];
  /** The last thing said about it was not to. */
  refused: boolean;
}

export function mergeWords(items: readonly TranscriptItem[], job: BotJob, all: readonly BotJob[]): MergeWords {
  const siblings = all.filter((other) => other.botId === job.botId && other.id !== job.id);
  const title = new RegExp(`(?:\\bthe )?${escaped(normal(job.title))}`, 'g');
  let told: string[] = [];
  let refused = false;
  for (const message of items.filter(typed)) {
    const request = message.id === job.askedIn;
    if (!request && message.ts < job.createdAt) continue;
    const others = siblings.filter((other) => other.createdAt <= message.ts && (!other.ended || other.ended.at > message.ts));
    const ready = (candidate: BotJob) => !!candidate.pr && (candidate.pr.openedAt ?? Infinity) <= message.ts;
    // Which job "it" means when nothing is named: the one this message asked for, the only one there
    // was, or the only one with something to merge.
    const obvious = request ? !siblings.some((other) => other.askedIn === job.askedIn) : !others.length || ready(job) && !others.some(ready);
    let subject: 'this' | 'other' | undefined;
    for (const sentence of message.text.split(/\n/).flatMap((line) => normal(line).split(/(?<=[.!?;])\s/))) {
      const here = names(sentence, job);
      const elsewhere = siblings.some((other) => names(sentence, other, true));
      if (here !== elsewhere) subject = here ? 'this' : 'other';
      // A title can hold any word: "merge Stop the flicker" doesn't say to stop.
      const said = sentence.replace(title, 'it');
      const mentions = said.match(MENTIONS)?.length ?? 0;
      if (!mentions) {
        const going = !!told.length || !!job.mergeRequest && job.mergeRequest.at <= message.ts;
        if (!going || elsewhere || !HOLDS.test(said)) continue;
        told = [];
        refused = true;
        continue;
      }
      if (REFUSES.test(said)) {
        if (!here && (elsewhere || mentions === 1 && REFUSES_OTHERS.test(said))) continue;
        told = [];
        refused = true;
        continue;
      }
      const command = said.endsWith('?') ? undefined : commandIn(said);
      if (!command || elsewhere) continue;
      // A number names a pull request, and it has to be this one's.
      const number = /\d+/.exec(command)?.[0];
      if (number && Number(number) !== job.pr?.number) continue;
      // Said of a job by name, of the one just named, of all of them, or of the only one it can mean.
      if (!(here || (subject ? subject === 'this' : obvious || PLURAL.test(command)))) continue;
      told.push(sentence);
      refused = false;
    }
  }
  return { told, refused };
}

/** Whether these are the user's own words telling the bot to merge this job, and still stand. */
export const allows = (words: MergeWords, quote: string): boolean => {
  const wanted = normal(quote);
  return wanted.search(MENTIONS) >= 0 && words.told.some((sentence) => sentence.includes(wanted));
};
