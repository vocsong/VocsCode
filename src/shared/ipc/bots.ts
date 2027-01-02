import type { Bot, BotJobWork, BotProfile, BotsSnapshot, LeftoverResult, LeftoverScan } from '../bots';
import type { InvestigationQuote, ReviewAction, ReviewQuote } from '../review';
import type { OwnQuote, OwnRequest, OwnRunner, OwnWhat } from '../own-review';
import type { AutoChange, AutoQuote } from '../review-auto';
import type { ProjectCorrection, ProjectVerification } from '../project-verification';
import type { JobTestMatrix } from '../test-matrix';
import type { ProjectCosts } from '../check-costs';
import type { JobVerification, Tuning } from '../verification';

/** Vocs Bots, their jobs and reviews. Part of `IpcContract` in ../ipc.ts. */
export interface BotsContract {
  /** Vocs Bots. Every channel is desktop-owner-only. */
  'bots:snapshot': [void, BotsSnapshot];
  'bots:compute': [{ id: string; command?: import('../bot-compute-view').BotComputeCommand }, import('../bot-compute-view').BotComputeView | null];
  'bots:create': [BotProfile, Bot];
  'bots:update': [{ id: string; profile: BotProfile }, Bot];
  /** The bot's conversation, made on first use. */
  'bots:open': [{ id: string }, { sessionId: string }];
  /** A new conversation; the bot keeps its memory. */
  'bots:fresh': [{ id: string }, { sessionId: string }];
  'bots:archive': [{ id: string; archived: boolean }, void];
  'bots:remove': [{ id: string }, void];
  /** Without `memoryId` it adds; empty text removes. */
  'bots:memory': [{ id: string; memoryId?: string; text: string }, void];
  /** `clean` retries a cleanup that was held up; `keep` leaves what an ended job still holds for good, and `remove` takes it away behind a restore point; `start` stops waiting and tries again; `continue` and `hold` are about a usage limit. */
  'bots:job': [{ id: string; action: 'stop' | 'drop' | 'clean' | 'start' | 'merge' | 'ask' | 'continue' | 'hold' | 'keep' | 'remove' | 'sync'; agreed?: string[] }, { message: string }];
  /** What a review of this job would cost, or why it can't be reviewed now. Starts nothing. */
  'bots:reviewQuote': [{ id: string }, ReviewQuote];
  /** What looking into one finding would cost, or why it can't be done now. Starts nothing. */
  'bots:investigateQuote': [{ id: string; finding: string }, InvestigationQuote];
  'bots:review': [{ id: string } & ReviewAction, { message: string }];
  /** What can be reviewed in a session of the user's own, and what the chosen review would send where. Starts nothing. */
  'bots:ownReviewQuote': [{ sessionId: string; what?: OwnWhat; on?: OwnRunner }, OwnQuote];
  'bots:ownReview': [OwnRequest, { message: string }];
  /** `look`: compares what was reviewed in this session with what is there now. */
  'bots:ownReviewAction': [{ id: string; action: 'stop' | 'hide' | 'look' }, { message: string }];
  /** What automatic reviews of a project's jobs, or of one job, would mean. Changes and starts nothing. */
  'bots:autoQuote': [{ scope: 'project' | 'job'; key: string }, AutoQuote];
  /** Sets one switch. Only the user's own window can. */
  'bots:auto': [AutoChange, { message: string }];
  /** Stops everything the app starts by itself, or allows it again. Only the user's own window can. */
  'bots:automation': [{ stopped: boolean }, { message: string }];
  /** Whether merges into the same branch go one after the other. Only the user's own window can; it allows no merge. */
  'bots:mergeQueue': [{ on: boolean }, { message: string }];
  /** Whether earlier results are shown as reused, and whether the app's own reviews are held back. Only the user's own window can; neither allows a merge. */
  'bots:tuning': [Partial<Tuning>, { message: string }];
  /** What checks and reviews of one of the user's projects took, from what is on file. Starts nothing. */
  'bots:projectCosts': [{ root: string }, ProjectCosts];
  /** What exactly holds this job's pull request. Reads only: it starts no check and authorizes nothing. */
  'bots:verification': [{ id: string }, JobVerification];
  /** What checks one of the user's projects has, by reading it. Runs, changes and sends nothing. */
  'bots:project': [{ root: string }, ProjectVerification];
  /** Another remote or target branch than the one found, for that view alone. */
  'bots:projectCorrect': [ProjectCorrection, ProjectVerification];
  /** Which test groups of its newest CI run really ran. Reads only, and holds nothing. */
  'bots:testMatrix': [{ id: string }, JobTestMatrix];
  /** What each project's own rules say about draft pull requests. Only a proposal: the setting is the user's. */
  'bots:draftRules': [void, { root: string; file: string; says: string }[]];
  /** What an ended job still holds right now. */
  'bots:jobWork': [{ id: string }, BotJobWork];
  /** The same two for the bot itself, whose jobs are decided on one by one. */
  'bots:limit': [{ id: string; action: 'continue' | 'hold' }, { message: string }];
  /** `chosen`: indexes of options. Absent `answer`: the user dismissed it, which answers nothing. */
  'bots:decision': [{ id: string; answer?: { chosen: number[]; words?: string } }, void];
  'bots:suggestion': [{ id: string; answer: 'started' | 'later' | 'never' }, void];
  /** Brings a cleaned-up branch back and names it. */
  'bots:restore': [{ id: string }, { branch: string }];
  'bots:scanLeftovers': [{ root: string }, LeftoverScan];
  'bots:removeLeftovers': [{ scanId: string; ids: string[] }, LeftoverResult[]];
}
