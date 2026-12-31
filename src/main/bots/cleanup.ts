/**
 * What is said of an ended job that could not be cleaned up: whether the user has to do anything, and what. One
 * sentence for the card and for the bot, so both say the same. The rules that keep work safe are in jobs.ts.
 */
import type { BotHeld, BotJob, BotJobCleanup } from '../../shared/bots';
import { errorMessage } from '../util/async';
import { Stuck } from './steps';
import { Held } from './worktrees';

export const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
export const some = (names: readonly string[]): string => names.slice(0, 4).join(', ') + (names.length > 4 ? ` and ${names.length - 4} more` : '');

type Say = Required<Pick<BotJobCleanup, 'why' | 'reason'>> & Pick<BotJobCleanup, 'calm'>;

/** It passes, or may, without anybody doing something about it. */
const PASSING: readonly BotHeld[] = ['open', 'stuck', 'git', 'changed', 'other'];
export const mayPass = (why: BotHeld | undefined): boolean => PASSING.includes(why ?? 'other');

/** Work that would be lost, so it takes somebody's word to remove it. Shared by bot cleanup and the unified worktree janitor. */
export const holdsWork = (why: BotHeld | undefined): boolean => why === 'commits' || why === 'files';

/** Reasons an orphan or ended worktree must stay untouched for Leftovers rather than being auto-pruned. */
export const preservesForLeftovers = (why: BotHeld | undefined): boolean => holdsWork(why) || why === 'unfinished';

/** The user takes back that what a job holds goes with it. */
export const discards = ({ discard, keep, ended }: Pick<BotJob, 'discard' | 'keep' | 'ended'>): boolean => !!discard || ended?.outcome === 'dropped' && !keep;

interface Unmerged {
  commits: number;
  /** How many of them are on its own branch, not on one that its agents made. */
  own: number;
  files: number;
  names: string;
  /** The branch it was to land on. */
  base: string;
  /** Its folder is gone, and only the branch is left. */
  branchOnly?: boolean;
}

/**
 * Commits alone are mostly a choice, such as a build to play with, and the bot is told of them. Files nobody committed
 * are mostly forgotten, and so is what came after a merge or was let through by the user. Those are asked about.
 */
export function unmerged(job: Pick<BotJob, 'keep' | 'pr' | 'mayMerge'>, { commits, own, files, names, base, branchOnly }: Unmerged): Say {
  const why = files ? 'files' : 'commits';
  const them = (n: number) => n === 1 ? 'it' : 'them';
  if (!job.keep && files) return { why, reason: `${count(files, 'file')} ${files === 1 ? 'was' : 'were'} never committed: ${names}. Choose whether to keep or remove ${them(files)}.` };
  if (!job.keep && own && job.pr?.state === 'merged') return { why, reason: `${count(own, 'commit')} came after the merge and ${own === 1 ? 'is' : 'are'} not in ${base}. Choose whether to keep or remove ${them(own)}.` };
  if (!job.keep && own && job.mayMerge) return { why, reason: `This was to be merged, but ${count(own, 'commit')} ${own === 1 ? 'is' : 'are'} not in ${base}. Ask the bot to merge ${them(own)}, or choose to keep or remove ${them(own)}.` };
  if (!commits && !files) return { why: 'files', calm: true, reason: 'Its folder is kept, with files that Git leaves out, such as a build.' };
  const what = [...(commits ? [count(commits, 'commit')] : []), ...(files ? [count(files, 'uncommitted file')] : [])].join(' and ');
  return { why, calm: true, reason: `Not merged: ${what} ${commits + files === 1 ? 'is' : 'are'} kept in its ${branchOnly ? 'branch' : commits ? 'folder and branch' : 'folder'}.` };
}

/** The user agreed to remove what was there then, not what came later. */
export const ADDED: Say = { why: 'files', reason: 'Something was added after you chose to remove this. Choose again whether to keep or remove it.' };

/** The app looks no further into what the user or its bot said should stay. */
export const LEFT_ALONE: Say = { why: 'files', calm: true, reason: 'Its folder is left as it is. The app can’t read its project right now.' };

const AGAIN = 'then choose “Clean up again”.';

/** `left`: what the job's sessions left running, any of which can be what has it open. `again`: the app tries once more by itself. */
function open(file: string | undefined, left: readonly string[], again: boolean): string {
  const what = `A program still has ${file ?? (left.length ? 'its folder' : 'a file in its folder')} open.`;
  return `${what}${left.length ? ` Still running: ${some(left)}.` : ''} Close ${left.length ? 'what uses it' : 'that program'}${again ? '. The app tries again by itself.' : `, ${AGAIN}`}`;
}

/** What stood in the way, and what to do about it. For `left` and `again` see `open`. */
export function explain(error: unknown, job: Pick<BotJob, 'discard' | 'keep' | 'ended'>, left: readonly string[] = [], again = false): Say {
  const why = error instanceof Stuck ? 'stuck' : error instanceof Held ? error.why : 'other';
  const file = error instanceof Held ? error.file : undefined;
  // Nobody asked for more than a clean-up, so the app does that once it can. What the user wants removed can have
  // changed by then, so that takes another word from them.
  const calm = !discards(job);
  switch (why) {
    case 'unfinished': return { why, reason: 'A merge or rebase was left half done in its folder. Ask the bot to finish or cancel it.' };
    case 'shared': return calm ? { why, calm, reason: `${file ?? 'Another session'} still uses its folder. It is cleaned up once that session is archived.` }
      : { why, reason: `${file ?? 'Another session'} still uses its folder. Archive that session, ${AGAIN}` };
    case 'branch': return calm ? { why, calm, reason: 'Its branch is open in another folder. It is cleaned up once that is over.' }
      : { why, reason: `Its branch is open in another folder. Switch that folder to another branch, ${AGAIN}` };
    case 'open': return { why, reason: open(file, left, again) };
    case 'stuck': return { why, reason: 'Its folder doesn’t respond. Restart Vocs Code to finish the clean-up.' };
    case 'locked': return { why, reason: 'Its folder is locked against removal. Ask the bot to unlock it.' };
    case 'nested': return { why, reason: `Another copy of the project lies inside its folder. Remove that one first, ${AGAIN}` };
    case 'submodules': return { why, reason: `It holds other Git projects, so the app can’t delete ${file ?? 'its folder'}. Delete that folder yourself, ${AGAIN}` };
    case 'large': return { why, reason: `Its uncommitted files are too big for a restore point. Move or delete the big ones, ${AGAIN}` };
    case 'repo': return { why, reason: `Another Git project lies inside its folder. Move it out, ${AGAIN}` };
    case 'git': return { why, reason: `The app can’t read its project or folder. Check that both are there and the drive is connected, ${AGAIN}` };
    case 'changed': return { why, reason: `Its folder keeps changing. Close what still works in it, ${AGAIN}` };
    case 'commits': case 'files': case 'other': {
      const said = errorMessage(error).trim();
      return { why: 'other', reason: `It could not be cleaned up: ${said}${/[.!?]$/.test(said) ? '' : '.'} Choose “Clean up again”, or ask the bot.` };
    }
  }
}

/** Earlier versions saved only a sentence, and called every one of them the user's business. */
export function explainOld(job: BotJob): void {
  const { cleanup, ended } = job;
  if (cleanup?.state !== 'blocked' || cleanup.why || !ended) return;
  const said = cleanup.reason ?? '';
  const [, commits, base] = /^(\d+) commits? on .+ never landed on (.+)\.$/s.exec(said) ?? [];
  const [, files, names] = /^(\d+) uncommitted files? in .+?: (.+)\.$/s.exec(said) ?? [];
  // What else there was is looked at again as soon as the app runs.
  const now: Pick<BotJobCleanup, 'why' | 'calm' | 'reason'> = commits && base ? unmerged(job, { commits: Number(commits), own: Number(commits), files: 0, names: '', base })
    : files && names ? unmerged(job, { commits: 0, own: 0, files: Number(files), names, base: '' })
      : said.startsWith('A rebase or merge is unfinished') ? explain(new Held('unfinished', said), job) : { why: 'other' };
  Object.assign(cleanup, now);
  if (now.why === 'commits' && ended.outcome === 'landed' && job.pr?.state !== 'merged') ended.outcome = 'finished';
}
