/**
 * What the user has said about merging one job, read only from what they typed in the bot's chat.
 * When it isn't clear which job a sentence is about, or whether it is an instruction at all, it
 * counts for nothing and the user is asked with a card.
 */
import type { BotJob } from '../../shared/bots';
import type { TranscriptItem } from '../../shared/types';

type Typed = Extract<TranscriptItem, { kind: 'user' }>;

const TELLS = /\bmerge\b|\bship it\b|\bland it\b/;
const MENTIONS = /\bmerg(?:e|es|ed|ing)\b|\bship it\b|\bland it\b/;
const REFUSES = /\b(?:don't|dont|do not|never|not|hold off|hold on|wait|stop)\b/;
/** Conditions this code cannot check, and words that hand the decision back. */
const HEDGES = /\b(?:without|before|unless|until|ask|if|should|could|maybe|explain|how|why|what)\b/;
const SOMETHING_ELSE = /\b(?:anything else|others?|another|the rest)\b/;
const EVERYTHING = /\b(?:all|both|everything|each|every|them)\b/;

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
  let told: string[] = [];
  let refused = false;
  for (const message of items.filter(typed)) {
    const request = message.id === job.askedIn;
    if (!request && message.ts < job.createdAt) continue;
    const text = normal(message.text);
    if (!MENTIONS.test(text)) continue;
    const named = names(text, job);
    const others = siblings.filter((other) => other.createdAt <= message.ts && (!other.ended || other.ended.at > message.ts));
    const elsewhere = !named && siblings.some((other) => names(text, other, true));
    if (elsewhere) continue;
    // Which job "merge it" means: the only one there was, or the only one with something to merge.
    const ready = (candidate: BotJob) => !!candidate.pr && (candidate.pr.openedAt ?? Infinity) <= message.ts;
    const clear = named || !others.length || ready(job) && !others.some(ready);
    for (const sentence of text.split(/(?<=[.!?;])\s|\n/)) {
      // A title can hold any word: "merge Stop the flicker" doesn't say to stop.
      const said = sentence.replaceAll(normal(job.title), 'it');
      if (!MENTIONS.test(said)) continue;
      if (REFUSES.test(said)) {
        if (SOMETHING_ELSE.test(said)) continue;
        told = [];
        refused = true;
      } else if (TELLS.test(said) && !HEDGES.test(said) && !said.endsWith('?') && (request || clear || EVERYTHING.test(said))) {
        told.push(sentence);
        refused = false;
      }
    }
  }
  return { told, refused };
}

/** Whether these are the user's own words telling the bot to merge this job, and still stand. */
export const allows = (words: MergeWords, quote: string): boolean => {
  const wanted = normal(quote);
  return TELLS.test(wanted) && words.told.some((sentence) => sentence.includes(wanted));
};
