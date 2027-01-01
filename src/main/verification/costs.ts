/** What checks and reviews of a project took. Reads the engine's saved reports and the app's own review records, and starts nothing. */
import path from 'node:path';
import { spread, type CheckCosts, type ProjectCosts, type ReviewCosts } from '../../shared/check-costs';
import type { ReviewState } from '../../shared/review';
import type { SessionMeta } from '../../shared/types';
import { totalTokens } from '../../shared/usage-rollup';
import { diskFs as fs } from '../util/disk-fs';
import { samePath } from '../util/paths';
import { evidenceFolder, REPORT_FILE } from './job';
import { readRecord, type VerificationReaders } from './read';
import { reportSchema, type Report } from './records';

/** The newest reports that are looked into. */
const MOST_REPORTS = 400;
const MOST_CHECKS = 8;

export function reviewCosts(root: string, states: readonly Readonly<ReviewState>[], session: (id: string) => Pick<SessionMeta, 'usage'> | undefined): ReviewCosts {
  const over = states.flatMap(({ scopes, attempts, investigations }) => {
    const own = new Set(scopes.filter(({ projectRoot }) => samePath(projectRoot, root)).map(({ id }) => id));
    return [...attempts, ...investigations ?? []].filter(({ scopeId, sessionId, endedAt }) => own.has(scopeId) && sessionId && endedAt !== undefined);
  });
  const between = (from: number | undefined, to: number | undefined) => from === undefined || to === undefined ? undefined : to - from;
  const used = [...new Set(over.flatMap(({ sessionId }) => sessionId ?? []))].map((id) => session(id)?.usage);
  // The app starts counting at zero, so a zero says that nobody reported anything.
  const sum = (values: readonly (number | undefined)[]) => {
    const known = values.flatMap((value) => value || []);
    return { total: known.reduce((all, value) => all + value, 0), sample: known.length, unknown: values.length - known.length };
  };
  return {
    sessions: over.length,
    waiting: spread(over.map(({ createdAt, startedAt }) => between(createdAt, startedAt))),
    running: spread(over.map(({ startedAt, endedAt }) => between(startedAt, endedAt))),
    total: spread(over.map(({ createdAt, endedAt }) => between(createdAt, endedAt))),
    tokens: sum(used.map((usage) => usage && totalTokens(usage))),
    usd: sum(used.map((usage) => usage?.costUsd))
  };
}

export function checkCosts(reports: readonly Report[], left: { unreadable: number; older: number } = { unreadable: 0, older: 0 }): CheckCosts {
  // The same report can be saved under two names.
  const once = [...new Map(reports.map((report) => [`${report.binding.candidate} ${report.startedAt} ${report.finishedAt}`, report])).values()].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  const ran = once.flatMap((report) => report.checks.filter(({ source, status }) => source === 'run' && status !== 'NOT_RUN').map((check) => ({ check, base: report.binding.base })));
  const seen = new Set<string>();
  const repeated = { runs: 0, ms: 0 };
  for (const { check, base } of ran) {
    if (!check.inputsSha256 || !check.definitionSha256) continue;
    const key = [check.id, base, check.definitionSha256, check.inputsSha256].join(' ');
    if (seen.has(key)) { repeated.runs++; repeated.ms += check.durationMs ?? 0; }
    seen.add(key);
  }
  const checks = [...new Set(ran.map(({ check }) => check.id))].map((check) => ({ check, running: spread(ran.filter((run) => run.check.id === check).map((run) => run.check.durationMs)) }));
  return {
    reports: once.length, since: once[0] ? Date.parse(once[0].startedAt) : null, runs: spread(ran.map(({ check }) => check.durationMs)),
    checks: checks.sort((a, b) => b.running.total - a.running.total).slice(0, MOST_CHECKS), repeated, ...left
  };
}

export async function projectCosts(root: string, states: readonly Readonly<ReviewState>[], session: (id: string) => Pick<SessionMeta, 'usage'> | undefined, git: VerificationReaders['git'], now: number): Promise<ProjectCosts> {
  const folder = await evidenceFolder(root, git);
  const names = folder ? await fs.readdir(folder).catch((error: NodeJS.ErrnoException): string[] => {
    if (error.code === 'ENOENT') return [];
    throw error;
  }) : [];
  const files = (await Promise.all(names.filter((name) => name.endsWith(REPORT_FILE)).map(async (name) => {
    const file = path.join(folder ?? '', name);
    return { file, at: await fs.stat(file).then(({ mtimeMs }) => mtimeMs, () => 0) };
  }))).sort((a, b) => b.at - a.at);
  const reports: Report[] = [];
  let unreadable = 0;
  // One after the other: a report can be large.
  for (const { file } of files.slice(0, MOST_REPORTS)) {
    const record = await readRecord(file);
    const { data } = reportSchema.safeParse(record.state === 'read' ? record.value : undefined);
    if (data) reports.push(data); else unreadable++;
  }
  return { reviews: reviewCosts(root, states, session), checks: checkCosts(reports, { unreadable, older: Math.max(files.length - MOST_REPORTS, 0) }), at: now };
}
