/** What exactly holds a bot job's pull request: finds the records of it and has them judged. Starts and changes nothing. */
import path from 'node:path';
import type { z } from 'zod';
import type { BotJob } from '../../shared/bots';
import { githubRepoFromUrl } from '../../shared/github-pull-request';
import { AXIS_WORDS, isLiveReview, type JobReview, type ReviewAxis } from '../../shared/review';
import type { Decision, JobVerification } from '../../shared/verification';
import { gh, git } from '../git/exec';
import { diskFs as fs } from '../util/disk-fs';
import { gitTestedBase } from '../git/github';
import { DEVELOP_RULES } from './evaluate';
import type { PullRequestFacts } from './github';
import { readRecord, readVerification, type VerificationReaders, type VerificationRequest } from './read';
import { checklistSchema, planSchema, reportSchema, type Plan, type Report } from './records';
import { checkUses } from './reuse';

/** Where the playbooks' engine wrapper saves its output, in the main checkout. */
const EVIDENCE = ['.vstack-state', 'evidence'];
export const REPORT_FILE = '.vstack-report.json';
const KINDS = { plan: '.plan.json', report: REPORT_FILE, checklist: '.develop.json' } as const;
/** The newest of each kind that are looked into. */
const MOST_FILES = 60;

type Files = VerificationRequest['files'];

/** Undefined where there is no Git repository. */
export async function evidenceFolder(projectRoot: string, git: VerificationReaders['git']): Promise<string | undefined> {
  const common = await git(projectRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return common.code === 0 ? path.join(path.dirname(common.stdout.trim()), ...EVIDENCE) : undefined;
}

/**
 * Picks this change's records by what they say they are about; a file's name only decides when none is about it, so
 * that an outdated one is shown as outdated. The newest report counts, with the plan and checklist that belong to it.
 */
async function findRecords(folder: string, { head, headBranch }: PullRequestFacts): Promise<{ files: Files; plan: Plan | undefined; reports: Report[] }> {
  // A folder that is there but can't be listed is an error to show, not an empty one.
  const names = await fs.readdir(folder).catch((error: NodeJS.ErrnoException): string[] => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const newest = async (ending: string) => {
    const found = await Promise.all(names.filter((name) => name.endsWith(ending)).map(async (name) => {
      const file = path.join(folder, name);
      return { file, name, at: await fs.stat(file).then((stat) => stat.mtimeMs, () => 0) };
    }));
    return found.sort((a, b) => b.at - a.at).slice(0, MOST_FILES);
  };
  const read = async (ending: string) => Promise.all((await newest(ending)).map(async (entry) => ({ ...entry, record: await readRecord(entry.file) })));
  const [plans, reports, checklists] = await Promise.all([read(KINDS.plan), read(KINDS.report), read(KINDS.checklist)]);
  const key = headBranch.replaceAll('%', '%25').replaceAll('/', '%2F').replaceAll('\\', '%5C');
  /** The branch's own file wins over an older one if it can't be read: nobody knows what the newer one would say. */
  const pick = (ending: string, all: typeof plans, schema: z.ZodType, chosen: string | undefined): string | undefined => {
    const named = all.find(({ name }) => name === key + ending);
    if (!named || !chosen) return named?.file ?? chosen;
    const isNewer = named.at > (all.find(({ file }) => file === chosen)?.at ?? 0);
    return isNewer && !(named.record.state === 'read' && schema.safeParse(named.record.value).success) ? named.file : chosen;
  };

  const readable = reports.flatMap(({ file, record }) => {
    const { data } = reportSchema.safeParse(record.state === 'read' ? record.value : undefined);
    return data && record.state === 'read' ? [{ file, data, sha256: record.sha256 }] : [];
  });
  const ownReports = readable.filter(({ data }) => data.binding.candidate === head)
    // Of two that ended at the same moment, the pass proves nothing.
    .sort((a, b) => Date.parse(b.data.finishedAt) - Date.parse(a.data.finishedAt) || Number(a.data.outcome === 'PASS') - Number(b.data.outcome === 'PASS'));
  const report = ownReports[0];
  const ownPlans = plans.flatMap(({ file, record }) => {
    const { data } = planSchema.safeParse(record.state === 'read' ? record.value : undefined);
    return data?.binding.candidate === head ? [{ file, data }] : [];
  });
  const plan = ownPlans.find(({ data }) => report && (['base', 'patchId', 'policySha256', 'taskSha256'] as const).every((pin) => data.binding[pin] === report.data.binding[pin])) ?? ownPlans[0];
  const ownChecklists = checklists.flatMap(({ file, record }) => {
    const { data } = checklistSchema.safeParse(record.state === 'read' ? record.value : undefined);
    return data?.output.headRefOid === head ? [{ file, data }] : [];
  });
  const checklist = ownChecklists.find(({ data }) => data.reportSha256 === report?.sha256) ?? ownChecklists[0];
  return {
    files: {
      plan: pick(KINDS.plan, plans, planSchema, plan?.file), report: pick(KINDS.report, reports, reportSchema, report?.file),
      checklist: pick(KINDS.checklist, checklists, checklistSchema, checklist?.file)
    },
    plan: plan?.data, reports: readable.map(({ data }) => data)
  };
}

const reviewerOf = (axis: ReviewAxis): string => `The app’s ${AXIS_WORDS[axis]} reviewer`;

/**
 * The app's own reviews of the job, and who should have reviewed it. One that is not over, or ended without an answer, is
 * no yes. `stands`: reviews that also count for this commit on this base though they were made on another, and why. Each question has a reviewer of its own, and only the review that stands for it now decides.
 */
export function reviewAnswers(review: JobReview | undefined, pr: Pick<PullRequestFacts, 'repository' | 'number' | 'baseBranch' | 'base' | 'head'>, stands: ReadonlyMap<string, string> = new Map()): { decisions: Decision[]; reviewers: NonNullable<VerificationRequest['reviewers']> } {
  if (!review) return { decisions: [], reviewers: [] };
  const now = new Map(review.axes.map(({ axis, id }) => [axis, review.rounds.find((round) => round.id === id)]));
  const decisions = review.rounds.map((round): Decision => {
    const outcome = round.status === 'passed' && round.endedAt !== undefined ? 'given' : round.status === 'changes' ? 'refused' : 'inconclusive';
    const at = new Date(round.endedAt ?? (isLiveReview(round) ? Date.now() : round.startedAt ?? 0)).toISOString();
    const still = stands.get(round.id);
    const why = now.get(round.axis) !== round ? 'a later review took its place'
      : round.unverifiable ? 'its report is gone or was changed'
        : round.target.name.replace(/^origin\//, '') !== pr.baseBranch ? `it compared the commit with ${round.target.name}`
          : !still && round.target.sha !== pr.base ? `it compared the commit with ${round.target.name} at ${round.target.sha.slice(0, 8)}, not at ${pr.base.slice(0, 8)}` : undefined;
    return {
      schemaVersion: 1, id: round.id, kind: 'review', subject: { repository: pr.repository, pullRequest: pr.number, head: still ? pr.head : round.head }, policySha256: null,
      who: { name: reviewerOf(round.axis), kind: 'agent', role: 'reviewer' }, source: { kind: 'app' }, outcome,
      independence: { fresh: true, readOnly: true, family: round.independence ?? 'unknown' }, reason: null, risk: null,
      limits: [still ?? `Compared with ${round.target.name} at ${round.target.sha.slice(0, 8)}`], at, ...(why ? { ended: { at, why } } : {})
    };
  });
  const reviewers = review.axes.map(({ axis, id, why }) => {
    const answer = decisions.find((decision) => decision.id === id);
    // The app may let a pass of an earlier commit stand. That is said, but it is no review of this one.
    const stands = why && answer?.outcome === 'given' && !answer.ended && answer.subject.head !== pr.head ? answer.subject.head : undefined;
    return { name: reviewerOf(axis), ...(why && (!id || stands) ? { why } : {}), ...(stands ? { stands } : {}) };
  });
  return { decisions, reviewers };
}

/** For the hosted checks that count here and passed. One that can't be confirmed is left out. */
async function testedBases({ hosted, head }: PullRequestFacts, ask: VerificationReaders['gh']): Promise<Record<string, string>> {
  const names = [...DEVELOP_RULES.requiredCi, ...DEVELOP_RULES.ciWhenItRuns];
  const found = await Promise.all(hosted.filter(({ workflow, run }) => workflow === DEVELOP_RULES.ciWorkflow && names.includes(run.check) && run.result === 'passed')
    .map(async ({ run }) => [run.id, await gitTestedBase(run.id, head, ask)] as const));
  return Object.fromEntries(found.flatMap(([url, base]) => (base ? [[url, base]] : [])));
}

export async function jobVerification(job: Pick<BotJob, 'pr' | 'plain' | 'projectRoot'>, review: JobReview | undefined, readers: VerificationReaders = { git, gh },
  standsOn: (pr: PullRequestFacts) => Promise<ReadonlyMap<string, string>> = async () => new Map(), reuse = false): Promise<JobVerification> {
  const repository = githubRepoFromUrl(job.pr?.url);
  if (job.plain || !job.pr || !repository) return { held: 'There is no pull request yet, so nothing can be said about one.' };
  let found: Awaited<ReturnType<typeof findRecords>> | undefined;
  const view = await readVerification({
    cwd: job.projectRoot, repository, pullRequest: job.pr.number, files: {},
    about: async (pr) => {
      const folder = await evidenceFolder(job.projectRoot, readers.git);
      found = folder ? await findRecords(folder, pr) : undefined;
      return {
        files: found?.files ?? {},
        ...reviewAnswers(review, pr, await standsOn(pr)),
        testedBases: await testedBases(pr, readers.gh)
      };
    }
  }, readers);
  const { base, baseBranch } = view.subject;
  if (base && (!view.trusted.policySha256 || !view.trusted.helperBlob)) {
    // Absent is something else than unreadable: other projects have rules this app can't read yet.
    const listed = await readers.git(job.projectRoot, ['--no-replace-objects', 'ls-tree', '-z', '--name-only', base, '--', '.vstack/policy.json', '.vstack/develop.mjs']);
    const names = listed.stdout.split('\0').filter(Boolean);
    if (listed.code === 0 && names.length < 2) return { held: `${baseBranch} has no verification policy with a develop checklist, so the app can’t tell what this project requires.` };
  }
  const at = Date.now();
  const uses = reuse && found ? await checkUses(job.projectRoot, view, found.plan, found.reports, readers, at) : undefined;
  return { view, at, ...(uses ? { uses } : {}) };
}
