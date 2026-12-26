/**
 * The two things the app itself reads in what the user types to a bot. Permission is only taken from
 * a message that is nothing but a merge command, so no other sentence can be mistaken for one. A no
 * is taken from anything that looks like one, because all it costs is being asked.
 */
import type { BotJob } from '../../shared/bots';

type Named = Pick<BotJob, 'id' | 'title' | 'pr'>;

/**
 * "Merge it", "ok, please merge 12", "Looks good! Merge it once the checks pass." The app waits for
 * checks anyway, so that one condition is met by the time it merges.
 */
const COMMAND = new RegExp([
  String.raw`^(?:(?:yes|yep|yup|yeah|sure|ok|okay|all|good|great|fine|nice|cool|perfect|awesome|right|approved|lgtm|looks|sounds|works|to me|for me|work|job|well done|thanks|thank you`,
  String.raw`|i'm happy|with (?:it|this|that)|you can|you may|go ahead|feel free|and|to|please|just|now|then|so)\b[,.!;:]* *)*`,
  String.raw`(?:(?:ship|land) (?:it|them)|merge(?: (?:it|this|that|(?:this|that) one|them|both|all|everything|(?:all|both|each) of them|(?:the |this |that )?(?:pr|pull request|job)|(?:(?:the )?(?:pr|pull request) )?#?\d+))?)`,
  String.raw`(?:,? (?:once|when|after|as soon as|if)(?: (?:(?:the |all |all the |its )?(?:checks?|tests?|ci|builds?)|it|they|everything|you)(?: is| are| has| have|'s|'re)?(?: all)?)? (?:pass(?:es|ed)?|green|ready|done|finished|complete))?`,
  String.raw`(?:,? (?:and|then|and then) (?:clean|tidy) (?:it |everything |this )?up)?(?:[,.!; ]+(?:please|pls|thanks|thank you|now|too|as well|right away|already|then|for me))*[.!; ]*$`
].join(''));
const PLURAL = /^(?:merge|ship|land) (?:them|both|all|each|everything)\b/;

const MENTIONS = /\bmerg(?:e|es|ed|ing)\b|\b(?:ship|land) (?:it|them)\b/;
const REFUSES = /\b(?:don't|dont|do not|can't|cannot|won't|shouldn't|mustn't|never|not|no|without|hold|wait|pause|stop|cancel|abort|skip|avoid|delay|postpone)\b/;

export const normal = (text: string): string => text.replace(/[’‘]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether the whole message tells the bot to merge, and could mean this job: one job, or every one it is about. */
export function mergeCommand(text: string, job: Named): 'one' | 'all' | undefined {
  const said = normal(text).replace(new RegExp(`"?(?:\\bthe )?${escaped(normal(job.title))}"?`), 'it');
  const command = COMMAND.test(said) ? said.slice(said.search(MENTIONS)) : undefined;
  const number = command && /\d+/.exec(command)?.[0];
  if (!command || number && Number(number) !== job.pr?.number) return undefined;
  return PLURAL.test(command) ? 'all' : 'one';
}

export const mentionsMerge = (text: string): boolean => MENTIONS.test(normal(text));

function names(sentence: string, { id, title, pr }: Named): boolean {
  const has = (pattern: string) => new RegExp(`(?:^|\\W)${pattern}(?:$|\\W)`).test(sentence);
  // A one-word title, such as "Tests", can turn up in any sentence.
  return has(id) || title.trim().includes(' ') && has(escaped(normal(title))) || !!pr && has(`(?:#|pr |pull request |merge )#?${pr.number}`);
}

/** The sentences that have to do with merging. */
const merging = (text: string): string[] => text.split(/\n/).flatMap((line) => normal(line).split(/(?<=[.!?;])\s/)).filter((sentence) => MENTIONS.test(sentence));

export const refusesMerge = (text: string): boolean => merging(text).some((sentence) => REFUSES.test(sentence));

/** The jobs a message says not to merge: the ones it names, or all of them where it names none. */
export function refusedJobs<T extends Named>(text: string, jobs: readonly T[]): T[] {
  const refused = new Set<T>();
  for (const sentence of merging(text)) {
    // A title can hold any word: "merge Stop the flicker" doesn't say to stop.
    if (!REFUSES.test(jobs.reduce((rest, { title }) => rest.replaceAll(normal(title), 'it'), sentence))) continue;
    const named = jobs.filter((job) => names(sentence, job));
    for (const job of named.length ? named : jobs) refused.add(job);
  }
  return jobs.filter((job) => refused.has(job));
}
