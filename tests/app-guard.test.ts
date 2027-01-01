/** What ends after a test process is gone: what carries its mark, and nothing else. */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { afterEach, expect, it } from 'vitest';

const helper = path.join(__dirname, 'fixtures', 'end-leftover-apps.mjs');
const started: ChildProcess[] = [];
afterEach(() => { for (const child of started.splice(0)) child.kill('SIGKILL'); });

/** Stands in for an app: it runs until it is ended. */
async function standIn(mark: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)', '--', mark], { stdio: ['ignore', 'pipe', 'inherit'] });
  started.push(child);
  await once(child.stdout!, 'data');
  return child;
}
const runs = (child: ChildProcess) => child.exitCode === null && child.signalCode === null;

it('ends only what the test process started, and only once that process is gone', async () => {
  const [mine, theirs] = [`--vocs-test-run=mine-${process.pid}`, `--vocs-test-run=theirs-${process.pid}`];
  const [first, other] = [await standIn(mine), await standIn(theirs)];
  // Its pipe closes when the test process ends.
  const waiting = spawn(process.execPath, [helper], { env: { ...process.env, VOCS_TEST_RUN_MARK: mine }, stdio: ['ignore', 'ignore', 'inherit', 'pipe'] });
  started.push(waiting);
  // The one that waits runs without a parent, so ending a process tree can't reach it.
  await once(waiting, 'exit');
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect(runs(first), 'kept while the test process runs').toBe(true);

  const second = await standIn(mine);
  (waiting.stdio[3] as Writable).end();
  await expect.poll(() => [runs(first), runs(second)], { timeout: 30_000 }).toEqual([false, false]);
  expect(runs(other), 'of another test process').toBe(true);
}, 60_000);
