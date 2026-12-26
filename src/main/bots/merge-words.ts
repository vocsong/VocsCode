/**
 * What the user has said about merging one job, read only from what they typed in the bot's chat.
 * Only a sentence that plainly tells the bot to merge this very job counts. Anything less clear
 * counts for nothing, which costs one click on a card; reading too much into it would merge
 * something nobody asked for.
 */
import type { BotJob } from '../../shared/bots';
import type { TranscriptItem } from '../../shared/types';

type Typed = Extract<TranscriptItem, { kind: 'user' }>;

const MENTIONS = /\bmerg(?:e|es|ed|ing)\b|\b(?:ship|land) it\b/;
/** "Merge it", "yes, ship it", "fix it and then merge it": never "the merge diff", "I'll merge it" or "merge main into it". */
const INSTRUCTS = new RegExp([
  String.raw`(?:^|[,;:–—(]\s*|\b(?:please|just|and|then|now|also|yes|yep|yeah|sure|ok|okay|fine|great|good|lgtm|you can|you may|go ahead and|(?:free|ok|okay|good|fine|safe) to|let's)\s+)`,
  String.raw`(?:merge\b(?!\s+(?:diff|conflicts?|commits?|requests?|queue|button|card|method|strategy|base|status|history|summary|message|order|main|master|develop|upstream|origin|the base)\b)|(?:ship|land) it\b)`
].join(''));
const REFUSES = /\b(?:don't|dont|do not|never|not|no|hold off|hold on|wait|stop|cancel)\b/;
/** "Don't merge anything else" leaves this one alone; "don't merge it or anything else" does not. */
const REFUSES_OTHERS = /\bmerg(?:e|ing) (?:anything else|(?:any |the )?others?\b)/;
/** The app waits for checks anyway, so these conditions are met by the time it merges. */
const CHECKED = /\b(?:once|when|after|as soon as|if) (?:(?:the |all |all the |its )?(?:checks?|tests?|ci|builds?|everything|it|they|them|that|this)(?:'s|'re)?(?: \w+)?? (?:pass(?:es|ed)?|green|succeeds?|ready|done|finish(?:es|ed)?|completes?|works?)|(?:it's|they're|you're|you are) (?:green|ready|done|finished))\b/g;
/** Conditions this code can't check, decisions handed back, someone else doing it, and talk about merging. */
const HEDGES = /\b(?:once|when|after|as soon as|if|until|till|unless|before|without|ask|later|tomorrow|tonight|maybe|perhaps|could|should|would|explain|how|why|what|which|who|review\w*|approv\w*|agree\w*|confirm\w*|i|i'll|i'd|i've|i'm|we|we'll|we'd|we're|let me|myself|ourselves|he|she|someone|somebody)\b/;
const EVERYTHING = /\b(?:all|both|everything|each|every|them|these)\b/;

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
  const title = new RegExp(escaped(normal(job.title)), 'g');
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
      if (!MENTIONS.test(said)) continue;
      if (REFUSES.test(said)) {
        if (elsewhere && !here || REFUSES_OTHERS.test(said)) continue;
        told = [];
        refused = true;
        continue;
      }
      const mine = here ? !elsewhere : !elsewhere && (subject ? subject === 'this' : obvious);
      if (!mine && !(EVERYTHING.test(said) && !elsewhere && !subject)) continue;
      if (said.endsWith('?') || !INSTRUCTS.test(said) || HEDGES.test(said.replace(CHECKED, ''))) continue;
      told.push(sentence);
      refused = false;
    }
  }
  return { told, refused };
}

/** Whether these are the user's own words telling the bot to merge this job, and still stand. */
export const allows = (words: MergeWords, quote: string): boolean => {
  const wanted = normal(quote);
  return INSTRUCTS.test(wanted) && words.told.some((sentence) => sentence.includes(wanted));
};
