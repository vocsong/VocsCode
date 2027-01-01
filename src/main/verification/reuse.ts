/**
 * Whether an earlier result of a check still says what a new run would say. Only if everything that decides it is known
 * to be the same: files, base, policy, task, check, engine, tools and platform. What is unknown means: run it again.
 *
 * It never settles a requirement. `evaluate.ts` still asks for a run of this commit, because reuse for a merge needs a
 * key the policy trusts and a signature the app can't check. For S12 and later: ask `reuseCheck` before a run that only
 * repeats, and never for the last proof.
 */
import type { CheckUse, VerificationView } from '../../shared/verification';
import { runCapture, which } from '../runtime';
import type { VerificationReaders } from './read';
import { canonicalJson, policySchema, sha256, type CheckDefinition, type EngineCheck, type Plan, type Report } from './records';

/** A result older than this is made anew, so that a full clean run happens now and then. Not measured: short on purpose. */
export const CLEAN_RUN_MS = 24 * 60 * 60_000;

/** All that decides a result. Undefined: nobody knows. */
export interface Surroundings {
  /** Every tracked file: sources, configuration, lockfile and fixtures. */
  tree: string | undefined;
  base: string | undefined;
  policySha256: string | undefined;
  taskSha256: string | undefined;
  /** Runs the check and reads its output. */
  engine: string | undefined;
  node: string | undefined;
  git: string | undefined;
  platform: string | undefined;
  arch: string | undefined;
}
export interface EarlierRun { head: string; finishedAt: string; result: EngineCheck; around: Surroundings }

const DIFFERS: Record<keyof Surroundings, { other: string; unknown: string }> = {
  tree: { other: 'Files of the project have changed since.', unknown: 'The files it ran on can’t be read any more.' },
  base: { other: 'It was compared with another commit of the target branch.', unknown: 'It isn’t known which base it was compared with.' },
  policySha256: { other: 'The verification policy has changed since.', unknown: 'It isn’t known which policy it ran under.' },
  taskSha256: { other: 'The task has changed since.', unknown: 'It isn’t known for which task it ran.' },
  engine: { other: 'Another version of the engine ran it.', unknown: 'It isn’t known which version of the engine ran it.' },
  node: { other: 'It ran with another version of Node.js.', unknown: 'The version of Node.js isn’t known.' },
  git: { other: 'It ran with another version of Git.', unknown: 'The version of Git isn’t known.' },
  platform: { other: 'It ran on another system.', unknown: 'It isn’t known on which system it ran.' },
  arch: { other: 'It ran on another kind of processor.', unknown: 'It isn’t known on which kind of processor it ran.' }
};
const PARTS = Object.keys(DIFFERS) as (keyof Surroundings)[];

/** Why this one is not the same run. Undefined: it is. */
function differs(check: CheckDefinition, { result, around }: EarlierRun, now: Surroundings): string | undefined {
  if (!result.definitionSha256 || !result.inputsSha256) return 'Its record is incomplete.';
  if (result.definitionSha256 !== sha256(canonicalJson(check))) return 'The check itself has changed since.';
  for (const part of PARTS) {
    if (!around[part] || !now[part]) return DIFFERS[part].unknown;
    if (around[part] !== now[part]) return DIFFERS[part].other;
  }
  return undefined;
}

function passed(check: CheckDefinition, { status, source, exitCode, signal, counts }: EngineCheck): boolean {
  if (status !== 'PASS' || source !== 'run' || exitCode !== 0 || signal) return false;
  if (counts) return counts.pass > 0 && counts.tests === counts.pass;
  return check.report === 'exit';
}

/** `check`: as the policy of the target branch defines it. `earlier`: in any order, runs of other commits. */
export function reuseCheck(check: CheckDefinition, now: Surroundings, earlier: readonly EarlierRun[], at: number): CheckUse {
  const again = (why: string): CheckUse => ({ check: check.id, use: 'again', why });
  if (check.source !== 'run' || check.kinds.includes('release')) return again('A review, an approval or proof for a release is always made anew.');
  if (!Array.isArray(check.needs ?? []) || (check.needs as unknown[] | undefined)?.length) return again('It needs tools whose version nobody records.');
  const ran = earlier.filter(({ result }) => result.id === check.id && result.source === 'run' && result.status !== 'NOT_RUN').sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt));
  const [last] = ran;
  if (!last) return again('No earlier run is on file.');
  const same = ran.filter((run) => !differs(check, run, now));
  const [found] = same;
  if (!found) return again(differs(check, last, now) ?? 'Nothing earlier is the same.');
  // Also how a clean run that disagrees with an earlier pass ends its reuse.
  if (same.some(({ result }) => !passed(check, result))) return again('It did not pass every time on exactly this.');
  const age = at - Date.parse(found.finishedAt);
  if (!(age >= 0)) return again('It isn’t known when it ran.');
  if (age > CLEAN_RUN_MS) return again('The last run is more than a day old, so it is time for a clean one.');
  return { check: check.id, use: 'reused', why: 'Files, base, policy, check, engine, tools and system are the same.', from: { head: found.head, at: Date.parse(found.finishedAt) } };
}

/** Node.js as a shell of this computer finds it. The app's own is another one. */
async function nodeVersion(cwd: string): Promise<string | undefined> {
  const node = which('node');
  const answer = node ? await runCapture(node, ['--version'], { cwd, timeoutMs: 10_000 }) : undefined;
  return answer?.code === 0 ? answer.stdout.trim() || undefined : undefined;
}

/** For each check of this commit's plan whether it ran, can be reused or has to run, and which ones no rule asks for. Undefined without a usable plan. */
export async function checkUses(cwd: string, view: VerificationView, plan: Plan | undefined, reports: readonly Report[], { git }: Pick<VerificationReaders, 'git'>, at: number, node: (cwd: string) => Promise<string | undefined> = nodeVersion): Promise<CheckUse[] | undefined> {
  const { base, head } = view.subject;
  if (!plan || !base || !head || plan.binding.candidate !== head || view.requirements.find(({ id }) => id === 'plan')?.state !== 'met') return undefined;
  const ask = async (...args: string[]): Promise<string | undefined> => {
    const result = await git(cwd, ['--no-replace-objects', ...args]);
    return result.code === 0 && !result.truncated ? result.stdout : undefined;
  };
  const text = await ask('cat-file', 'blob', `${base}:.vstack/policy.json`);
  if (text === undefined || sha256(text) !== view.trusted.policySha256) return undefined;
  const policy = policySchema.parse(JSON.parse(text));
  const heads = [...new Set([head, ...reports.map(({ binding }) => binding.candidate)])];
  const trees = new Map(await Promise.all(heads.map(async (commit) => [commit, (await ask('rev-parse', '--verify', '--quiet', '--end-of-options', `${commit}^{tree}`))?.trim()] as const)));
  const { taskSha256, policySha256 } = plan.binding;
  const now: Surroundings = { tree: trees.get(head), base, policySha256, taskSha256, engine: plan.vstack, node: await node(cwd), git: (await ask('--version'))?.trim(), platform: process.platform, arch: process.arch };
  const earlier = reports.flatMap((report): EarlierRun[] => {
    const { binding, runtime, vstack, finishedAt, checks } = report;
    const around: Surroundings = { tree: trees.get(binding.candidate), base: binding.base, policySha256: binding.policySha256, taskSha256: binding.taskSha256, engine: vstack, node: runtime.node, git: typeof runtime.git === 'string' ? runtime.git : undefined, platform: runtime.platform, arch: runtime.arch };
    // A container brings tools of its own, which are not those of this computer.
    return runtime.isolationImage ? [] : checks.map((result) => ({ head: binding.candidate, finishedAt, result, around }));
  });
  const planned = new Set(plan.checks.map(({ id }) => id));
  return policy.checks.map((check): CheckUse => {
    if (!planned.has(check.id)) return { check: check.id, use: 'left-out', why: 'No rule asks for it for these files.' };
    const item = view.requirements.find(({ id, source }) => id === check.id && source === 'engine');
    const own = item?.runs.find(({ binding }) => binding.head === head);
    if (own && !item?.reasons.some(({ code }) => code === 'check-reused')) return { check: check.id, use: 'ran', why: own.result === 'passed' ? 'It ran for this commit.' : 'It ran for this commit and did not pass.' };
    return reuseCheck(check, now, earlier, at);
  });
}
