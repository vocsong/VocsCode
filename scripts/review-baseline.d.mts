export interface Sample { n: number; unknown: number; median: number | null; p95: number | null; total: number | null }
export interface Share { n: number; unknown: number; yes: number | null }
export interface JobFacts {
  createdAt: number; endedAt: number | null; outcome: string; pr: number | null; mergedBy: string | null; turnedDown: number | null;
  workedMs: number | null; usd: number | null; messages: { at: number; by: 'bot' | 'you' }[] | null;
  questions: number | null; permissions: number | null; mergeCards: number | null;
}
export interface ProfileFacts { version: 1; until: number; jobs: JobFacts[]; chatQuestions: number | null }
export interface Facts extends ProfileFacts {
  prs: Record<string, { createdAt: number | null; mergedAt: number | null; commits: number | null; sha: string | null; runs: { sha: string; attempts: number; result: string }[] | null } | null>;
  fixes: { number: number; mergedAt: number | null; replaced: string[] }[] | null;
}
export interface Baseline {
  until: string;
  jobs: { n: number; outcomes: Record<string, number>; merged: number };
  ms: Record<'startToEnd' | 'startToPr' | 'prToMerge' | 'worked' | 'watchedAfterMerge', Sample>;
  counts: Record<'commits' | 'ciRuns' | 'ciCommits' | 'messagesFromBot' | 'messagesFromYou' | 'messagesAfterPr' | 'mergeTurnedDown' | 'questionsInJob' | 'permissionsInJob' | 'mergeCards', Sample>;
  shares: Record<'sentBackAfterPr' | 'ciFailedOrRepeated' | 'mergedByYou' | 'laterFixReplacedLines', Share>;
  usd: Sample;
  chatQuestions: number | null;
  notRecorded: string[];
}
export function readProfile(options: { profile: string; project: string; repo: string; until: number }): Promise<ProfileFacts>;
export function readGithub(facts: ProfileFacts, repo: string, options: { replaced: (sha: string) => Promise<string[]>; read?: (args: string[]) => Promise<unknown> }): Promise<Facts>;
export function replacedBy(project: string, sha: string): Promise<string[]>;
export function sample(values: (number | null)[]): Sample;
export function summarize(facts: Facts): Baseline;
export function format(result: Baseline): string;
