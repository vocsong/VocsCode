/** Reads the closing check of a pull request's newest CI run. Read only. Jobs that run the change had a part in the file, so it is only data: checked field by field, short, and shown as plain text. */
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { BotJob } from '../../shared/bots';
import { githubRepoFromUrl } from '../../shared/github-pull-request';
import { MATRIX_EXEMPTIONS, MATRIX_PROBLEMS, TEST_SYSTEMS, type JobTestMatrix, type TestMatrix } from '../../shared/test-matrix';
import { gh } from '../git/exec';
import { diskFs as fs } from '../util/disk-fs';
import { readRecord } from './read';

const MOST_BYTES = 512 * 1024;
const keys = <T extends object>(of: T) => z.enum(Object.keys(of) as [Extract<keyof T, string>, ...Extract<keyof T, string>[]]);
const word = z.string().max(200);
const count = z.number().int().nonnegative();
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const system = keys(TEST_SYSTEMS);
const problems = z.array(z.object({ code: keys(MATRIX_PROBLEMS), detail: word.optional() })).max(30);

/** Exported for the test that holds the script's output against it. */
export const matrixSchema: z.ZodType<TestMatrix> = z.object({
  schemaVersion: z.literal(1), repository: word.nullable(), kind: z.enum(['develop-pr', 'release']), commit, head: commit, runId: count.nullable(), attempt: count.nullable(),
  source: z.enum(['target', 'commit', 'change']), verdict: z.enum(['complete', 'incomplete', 'nothing-expected']), expected: count, arrived: count,
  groups: z.array(z.object({
    suite: word, title: word, system, arch: word, shard: count, shards: count, job: word, artifact: word,
    tests: z.object({ run: count, failed: count, skipped: count }).nullable(), package: z.object({ name: word, sha256: word }).optional(),
    state: z.enum(['ok', 'problem', 'not-applicable', 'other-run']), reason: keys(MATRIX_EXEMPTIONS).optional(), problems
  })).max(100),
  uncounted: z.array(z.object({ title: word, system, job: word, state: z.enum(['uncounted', 'problem', 'not-applicable']), problems })).max(30),
  unexpected: z.array(word).max(20), systemsNotRun: z.array(system).max(3)
});

const runsSchema = z.object({ workflow_runs: z.array(z.object({ id: count, run_attempt: count, status: z.string(), head_sha: z.string(), html_url: z.string() })) });
const artifactsSchema = z.object({ artifacts: z.array(z.object({ name: z.string(), expired: z.boolean(), size_in_bytes: count })) });

export async function jobTestMatrix({ pr, plain }: Pick<BotJob, 'pr' | 'plain'>, ask: typeof gh = gh): Promise<JobTestMatrix> {
  const repository = githubRepoFromUrl(pr?.url);
  if (plain || !pr || !repository) return { held: 'There is no pull request yet, so no tests ran for one.' };
  const api = async <T>(schema: z.ZodType<T>, route: string): Promise<T> => {
    const answer = await ask(undefined, ['api', `repos/${repository}/${route}`], 30_000);
    if (answer.code !== 0 || answer.truncated) throw new Error('GitHub could not be asked about the tests.');
    return schema.parse(JSON.parse(answer.stdout));
  };
  const { head: { sha } } = await api(z.object({ head: z.object({ sha: commit }) }), `pulls/${pr.number}`);
  const { workflow_runs: runs } = await api(runsSchema, `actions/workflows/ci.yml/runs?head_sha=${sha}&event=pull_request&per_page=20`);
  const run = runs.filter(({ head_sha }) => head_sha === sha).sort((a, b) => b.id - a.id)[0];
  const short = sha.slice(0, 8);
  if (!run) return { held: `CI has not run for commit ${short} yet.` };
  const name = `test-matrix-${run.run_attempt}`;
  const { artifacts } = await api(artifactsSchema, `actions/runs/${run.id}/artifacts?name=${name}`);
  const artifact = artifacts.find((entry) => entry.name === name);
  if (!artifact) {
    return { held: run.status === 'completed' ? `The closing check is missing in the CI run of commit ${short}. Nobody confirmed which tests ran.` : `CI is still running for commit ${short}. The closing check comes last.` };
  }
  if (artifact.expired) return { held: `The closing check of commit ${short} is too old. GitHub has deleted it.` };
  const unreadable = { held: `The closing check of commit ${short} can’t be read, so it counts for nothing.` };
  if (artifact.size_in_bytes > MOST_BYTES) return unreadable;
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-test-matrix-'));
  try {
    const got = await ask(undefined, ['run', 'download', String(run.id), '--repo', repository, '--name', name, '--dir', folder], 60_000);
    if (got.code !== 0) throw new Error('The closing check could not be fetched from GitHub.');
    const record = await readRecord(path.join(folder, 'test-matrix.json'));
    const { data: matrix } = matrixSchema.safeParse(record.state === 'read' ? record.value : undefined);
    if (!matrix) return unreadable;
    if (matrix.head !== sha || matrix.runId !== run.id || matrix.repository?.toLowerCase() !== repository.toLowerCase()) return { held: `The closing check is about something else than commit ${short}, so it counts for nothing.` };
    return { matrix, url: run.html_url };
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
}
