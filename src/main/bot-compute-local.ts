import { realpath, stat } from 'node:fs/promises';
import type { SessionConfig } from '../shared/session-types';
import type { Start } from '../shared/bot-compute-runner';
import type { BotJobs } from './bots/jobs';
import type { CheckoutService, Decision, LocalJobs } from './bot-compute-ports';
import { git, gitRoot } from './git/exec';
import { createWorktree, gitResolveCommit } from './git/worktrees';
import type { SessionManager } from './session-manager';

async function inspect(path: string) {
  const checkout = await realpath(path);
  const root = await gitRoot(checkout);
  if (!root || await realpath(root) !== checkout) throw Error('Link the existing checkout root');
  const common = await git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const origin = await git(checkout, ['remote', 'get-url', 'origin']);
  if (common.code !== 0 || origin.code !== 0 || !origin.stdout.trim()) throw Error('Missing checkout identity');
  const dir = await realpath(common.stdout.trim());
  const stamps = await Promise.all([checkout, dir].map(async p => {
    const info = await stat(p, { bigint: true });
    return [p, String(info.dev), String(info.ino)];
  }));
  const { createHash } = await import('node:crypto');
  return { checkout, identity: createHash('sha256').update(JSON.stringify([stamps, origin.stdout.trim()])).digest('hex') };
}
export const computeGit: CheckoutService = {
  inspect,
  async prepare(link, start) {
    const check = async () => {
      const current = await inspect(link.checkout);
      if (current.checkout !== link.checkout || current.identity !== link.identity) throw Error('Relink changed checkout');
    };
    await check();
    const result = await git(link.checkout, ['fetch', '--no-tags', '--no-recurse-submodules', 'origin', start.commit], 60000);
    if (result.code !== 0 || await gitResolveCommit(link.checkout, start.commit) !== start.commit) throw Error('Host cannot fetch pinned commit');
    await check();
    const tree = await createWorktree(link.checkout, `compute-${start.job}`, { startPoint: start.commit, confineTo: link.checkout });
    const head = await git(tree.path, ['rev-parse', '--verify', 'HEAD']);
    if (head.code !== 0 || head.stdout.trim() !== start.commit) throw Error('Unexpected worktree commit');
    return tree;
  },
};

/** Main-only bridge. The scheduler must hold its usual slots, sandbox and writer leases
 * through dispatch; an ask-mode session or a cwd alone is not a security boundary. */
export interface RestrictedScheduler {
  lookup: LocalJobs['lookup'];
  schedule(start: Start, tree: { path: string; branch: string },
    run: (config: SessionConfig, bind: (session: string) => Promise<string>) => Promise<string>): Promise<string>;
  /** Synchronous compare against the current job, session, card ID and immutable revision. */
  tool(id: string, card: Decision): { session: string; once: string; deny: string };
  merge(id: string, card: Decision, allow: boolean): Promise<void>;
}
export function localComputeJobs(scheduler: RestrictedScheduler, jobs: Pick<BotJobs, 'message' | 'stop'>,
  sessions: Pick<SessionManager, 'create' | 'send' | 'respondApproval'>): LocalJobs {
  return {
    lookup: job => scheduler.lookup(job),
    message: (id, prompt, options) => jobs.message(id, prompt, options),
    stop: (id, byUser) => jobs.stop(id, byUser),
    startRestricted(start, tree, authorize) {
      return scheduler.schedule(start, tree, async (config, bind) => {
        authorize();
        if (config.harness !== start.runtime || config.model?.model !== start.model) throw Error('Unavailable host runtime or model');
        const session = await sessions.create({ config: { ...config, projectRoot: tree.path, useWorktree: false, permissionMode: 'ask' } });
        if (await realpath(session.cwd) !== await realpath(tree.path)) throw Error('Wrong compute session root');
        const id = await bind(session.id);
        authorize();
        await sessions.send(session.id, { text: start.prompt });
        return id;
      });
    },
    async decide(id, card, allow) {
      if (card.action === 'merge') return scheduler.merge(id, card, allow);
      const binding = scheduler.tool(id, card);
      await sessions.respondApproval(binding.session, card.card, { optionId: allow ? binding.once : binding.deny });
    },
  };
}
