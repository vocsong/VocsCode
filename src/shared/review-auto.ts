/** Reviews that start by themselves: the switches per project, bot and job, and what the user sees before one is switched on. */
import type { EffortLevel, HarnessId, ModelRef } from './harness-types';

/** From less to more. `repair`: what a review confirms also goes to the builder, once. */
export const AUTO_MODES = ['off', 'review', 'repair'] as const;
export type AutoMode = (typeof AUTO_MODES)[number];
export const AUTO_SCOPES = ['project', 'bot', 'job'] as const;
export type AutoScope = (typeof AUTO_SCOPES)[number];
export const autoRank = (mode: AutoMode): number => AUTO_MODES.indexOf(mode);

/** One way the code would go, as the user was shown it. */
export interface AutoShown { harness: HarnessId; sendsTo: string; route: string; model?: ModelRef }

/** One switch. A project or a job is only on for what was shown then; a bot can only narrow its projects. */
export interface AutoSwitch {
  v: 1;
  scope: AutoScope;
  /** The project's folder, the bot's id or the job's. */
  key: string;
  mode: AutoMode;
  shown?: AutoShown[];
  /** Those the user confirmed for this job. */
  criteria?: string[];
  /** A job's own switch that only takes away from what its project allows. */
  narrows?: boolean;
  /** Why it is off, if it was not simply switched off. */
  why?: string;
  at: number;
}

/** `runs`: who would review, on what, and who gets the code. `held`: why that one can't. */
export interface AutoQuote {
  scope: 'project' | 'job';
  key: string;
  held?: string;
  /** Stands for all of this, so nothing else than what was shown is switched on. */
  agreement: string;
  runs: { bots: string[]; harness: HarnessId; model?: ModelRef; effort?: EffortLevel; sendsTo: string; held?: string }[];
  used?: number;
  criteria?: string[];
  suggested?: boolean;
}

/** `agreement`: needed for a project or a job that gets more than it has. */
/** `investigates`: they were told that this covers one investigation per job. */
export interface AutoChange { scope: AutoScope; key: string; mode: AutoMode; agreement?: string; criteria?: string[]; investigates?: boolean }

/** What holds for one job, and what decided it. */
export interface JobAuto {
  jobId: string;
  mode: AutoMode;
  from: AutoScope | 'none';
  /** What switched it off, or switched its repair off. */
  why?: string;
  /** What came of the last commit it handed over, if not a review, or what changed since the user agreed. */
  note?: string;
  /** A commit waits for its review. */
  waiting?: boolean;
}

export interface AutoView {
  projects: { root: string; mode: AutoMode; sendsTo: string[] }[];
  bots: { id: string; mode: AutoMode }[];
  jobs: JobAuto[];
  /** Why nothing starts by itself, whatever is set. */
  problem?: string;
}
