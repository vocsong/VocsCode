import { randomUUID, type KeyObject } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import type { Start, Update } from '../shared/bot-compute-runner';
import type { ApprovalRequest, ModelRef, SessionMeta, TranscriptItem } from '../shared/types';
import { identity } from './bot-compute';
import { computeJob } from './bot-compute-gate';
import { computeGit } from './bot-compute-local';
import { preparePublication, readyForDecision, type Published } from './bot-compute-pr';
import { HostRunner } from './bot-compute-runner';
import type { BotService } from './bots/service';
import type { SessionManager } from './session-manager';
import { mergePullRequest, previewMerge } from './git/pr-merge';

/** Trusted main-process settings indexed by immutable grant + peer bot, never by a remote
 * provider, credential, directory or harness path. Absent mapping is a denial. */
export interface HostBinding {
  botId: string;
  model: ModelRef;
  runtime: string;
  /** Only a local machine override may replace the controller's inherited selection. */
  override?: boolean;
  base?: string;
  limit?: number;
  hostCap: number;
  repository?: string;
}
interface Services {
  sessions: SessionManager;
  bots: Pick<BotService, 'computeScheduler' | 'isAutomationStopped'>;
  binding(grant: string, bot: string): HostBinding | undefined;
  availability(binding: HostBinding): Promise<'runtime' | 'sign-in' | 'model' | undefined>;
  failed(): void;
}

type Merge = Extract<TranscriptItem, { kind: 'info' }>;
type Pending = { revision: string; job: string; session: string; approval: string; request?: ApprovalRequest;
  publish?: () => Promise<Published>;
  merge?: { item: Merge; method: 'SQUASH' | 'MERGE'; title: string; body: string } };

/** Installed only by the desktop owner. No IPC, listeners, implicit enable or automatic pairing. */
export function createComputeHost(file: string, key: KeyObject, deps: Services) {
  const { bots, sessions, failed } = deps;
  const pending = new Map<string, Pending>();
  let closed = false;
  function binding(start: Start) {
    const config = deps.binding(start.grant, start.bot);
    if (closed || !config || !config.botId || !config.model.provider || !config.model.model ||
        !Number.isSafeInteger(config.hostCap) || config.hostCap < 1 ||
        (config.limit !== undefined && (!Number.isSafeInteger(config.limit) || config.limit < 1))) throw Error('Host configuration unavailable');
    return config;
  }
  function authorize(meta: SessionMeta) {
    const job = computeJob(meta);
    if (!job || meta.archived || meta.config.permissionMode !== 'ask' || bots.isAutomationStopped) throw Error('Inactive compute job');
    const start = runner.authorizeSession(job, meta.id, meta.cwd);
    const config = binding(start);
    if (meta.bot?.botId !== config.botId || !['claude', 'pi'].includes(start.runtime) || config.runtime !== start.runtime ||
        meta.config.harness !== start.runtime || start.model !== config.model.model || meta.config.model?.model !== start.model ||
        meta.config.model.provider !== config.model.provider) throw Error('Host binding changed');
    return config;
  }
  function session(id: string) {
    const meta = sessions.get(id);
    if (!meta) throw Error('Missing compute session');
    authorize(meta);
    return meta;
  }
  function lookup(job: string) {
    const matches = sessions.list({ refreshGit: false }).filter(meta => computeJob(meta) === job);
    if (matches.length > 1) throw Error('Ambiguous compute session');
    return matches[0];
  }
  async function deliver(id: string, text: string, kind: 'brief' | 'message') {
    const meta = session(id);
    if (await realpath(meta.cwd) !== meta.cwd) throw Error('Checkout changed');
    if (await deps.availability(authorize(meta))) throw Error('Host runtime, model or sign-in changed');
    session(id);
    await sessions.deliverBot(id, text, { name: 'Paired compute', kind }, 'now');
  }
  const runner: HostRunner = new HostRunner(file, identity(key), {
    check(start, operation) {
      binding(start);
      if (operation === 'launch' && bots.isAutomationStopped) throw Error('Host automation stopped');
    },
    settled: id => !!sessions.get(id) && sessions.activity(id).quiescent,
    canFollowUp: (start, id) => sessions.activity(id).quiescent && bots.computeScheduler.computeCapacity(binding(start).botId).ready,
    async reserve(start, launch) {
      const { botId } = binding(start);
      if (!bots.computeScheduler.computeCapacity(botId).ready) return;
      await bots.computeScheduler.withComputeSlot(botId, `compute:${start.job}`, launch);
    },
    settings(start) {
      const { botId, limit, hostCap, runtime, model, override } = binding(start);
      const inheritedLimit = bots.computeScheduler.computeCapacity(botId).limit;
      const effective = start.limit ? Math.min(start.limit, limit ?? inheritedLimit) : limit;
      return { inheritedLimit, limit: effective, hostCap, ...(override ? { runtime, model: model.model } : {}) };
    },
    async unavailable(start) {
      const config = binding(start);
      if (!['claude', 'pi'].includes(start.runtime) || config.runtime !== start.runtime) return 'runtime';
      if (config.model.model !== start.model || (!config.override && start.provider && config.model.provider !== start.provider)) return 'model';
      return deps.availability(config);
    },
  }, {
    async lookup(job) {
      const meta = lookup(job);
      if (!meta) return;
      const stopping = runner.list().find(j => j.start.job === job)?.stopClaimed;
      return { id: meta.id, ended: !!meta.archived || (!!stopping && sessions.activity(meta.id).quiescent) };
    },
    async startRestricted(start, tree, check) {
      const config = binding(start);
      if (lookup(start.job) || (config.runtime !== 'claude' && config.runtime !== 'pi') || start.runtime !== config.runtime || start.model !== config.model.model) throw Error('Invalid compute dispatch');
      check();
      const meta = await sessions.createForBot({ title: `Paired job ${start.job}`, config: {
        harness: config.runtime, ...(config.runtime === 'pi' ? { piRuntime: 'cli' as const } : {}), model: config.model, permissionMode: 'ask', projectRoot: tree.path, useWorktree: false,
      } }, { role: 'job', botId: config.botId, jobId: `compute:${start.job}` });
      if (meta.cwd !== tree.path || lookup(start.job)?.id !== meta.id) throw Error('Wrong compute session');
      check();
      runner.bindSession(start.job, meta.id);
      await deliver(meta.id, start.prompt, 'brief');
      return meta.id;
    },
    async message(id, prompt) {
      const meta = session(id);
      const botId = meta.bot?.botId;
      if (!botId) throw Error('Missing host bot');
      await bots.computeScheduler.withComputeSlot(botId, `compute:${computeJob(meta)}`, () => deliver(id, prompt, 'message'));
      return 'Delivered';
    },
    async stop(id) { await sessions.stop(id); return true; },
    async decide(id, decision, allow) {
      const card = pending.get(decision.card);
      if (!card || card.revision !== decision.revision || card.session !== id || computeJob(session(id)) !== card.job) throw Error('Stale compute approval');
      pending.delete(decision.card);
      if (decision.action === 'tool' && card.request) return sessions.settleComputeApproval(id, card.request, allow);
      if (decision.action === 'tool' && card.publish) {
        if (allow) runner.recordPublication(card.job, await card.publish());
        return;
      }
      if (!card.merge || decision.action !== 'merge') throw Error('Wrong decision');
      const { item, method, title, body } = card.merge;
      const target = item.mergeRequest;
      const live = (await sessions.transcript(id)).find(row => row.id === item.id);
      if (!target || target.outcome || target.sessionId !== id || live?.kind !== 'info' ||
          JSON.stringify(live.mergeRequest) !== JSON.stringify(target)) throw Error('Expired merge');
      if (allow) {
        const { url, head, base } = target;
        const published = runner.list().find(j => j.start.job === card.job)?.published;
        if (!published || published.url !== url || published.head !== head || published.base !== base || !await readyForDecision(published)) throw Error('PR changed or checks not ready');
        const result = await mergePullRequest({ url, head, base, method, title, body }, true, () => {
          const repo = authorize(session(id)).repository;
          return repo === published.repository && authorize(session(id)).base === base && sessions.activity(id).quiescent && !target.outcome;
        });
        if (!result.ok) throw Error('Merge refused');
      }
      sessions.resolveMergeCard(id, item, allow ? 'merged' : 'dismissed', allow ? method : undefined);
    },
  }, computeGit);

  async function answer(id: string, card: string, allow: boolean) {
    const current = pending.get(card);
    if (!current || current.session !== id || computeJob(session(id)) !== current.job) throw Error('Expired compute card');
    runner.answer(current.job, current.approval, allow);
    await runner.pump();
  }
  const detach = sessions.bindCompute({ authorize, answer });
  function publicationScope(job: string) {
    const entry = runner.list().find(j => j.start.job === job);
    if (!entry?.local || !entry.branch || !sessions.activity(entry.local).quiescent) throw Error('Wait for the job to settle');
    const meta = session(entry.local);
    const { repository, base } = authorize(meta);
    if (!repository || !base) throw Error('Link a host publication destination first');
    return { meta, repository, base, branch: entry.branch, parent: entry.start.commit, published: entry.published };
  }
  /** Local owner commands, never inferred from model text or a transcript URL. */
  async function requestPublication(job: string, title: string, body: string) {
    const scope = publicationScope(job);
    const { meta, repository, base, branch, parent } = scope;
    const check = () => {
      const live = publicationScope(job);
      if (live.published || live.repository !== repository || live.base !== base || live.meta.id !== meta.id || live.branch !== branch) throw Error('Publication target changed');
    };
    check();
    const { summary, publish } = await preparePublication({ cwd: meta.cwd, branch, parent, repository, base, title, body }, check);
    check();
    if ([...pending.values()].some(c => c.job === job && c.publish)) throw Error('Publication pending');
    const card = randomUUID();
    const revision = randomUUID();
    const approval = runner.request(job, { action: 'tool', card, revision, summary });
    pending.set(card, { job, session: meta.id, revision, approval, publish });
    return approval;
  }
  async function requestMerge(job: string, method: 'SQUASH' | 'MERGE') {
    const { meta, repository, base, published } = publicationScope(job);
    if (!published || published.repository !== repository || published.base !== base || !await readyForDecision(published)) throw Error('PR not ready; check its head, reviews and checks');
    const { url, head } = published;
    const preview = await previewMerge(url);
    if ('error' in preview || preview.warning || preview.hasHooks || preview.head !== head || preview.base !== base) throw Error('Merge preview changed');
    const draft = preview.drafts[method];
    const live = publicationScope(job);
    if (!draft || live.repository !== repository || live.base !== base || [...pending.values()].some(c => c.job === job && c.merge)) throw Error('Merge unavailable');
    const revision = randomUUID();
    const summary = `${method} ${url} @ ${head} into ${base}\n${draft.title}\n${draft.body}`;
    if (summary.length > 48000) throw Error('Review this merge locally');
    const mergeRequest = { sessionId: meta.id, url, head, base, method, summary, source: 'tool' as const, reason: 'Explicit compute owner decision required' };
    const card = sessions.postCard(meta.id, { text: summary, mergeRequest });
    const item: Merge = { id: card, ts: Date.now(), kind: 'info', level: 'info', text: summary, mergeRequest };
    const approval = runner.request(job, { action: 'merge', card, revision, summary });
    pending.set(card, { job, session: meta.id, revision, approval, merge: { item, method, ...draft } });
    return approval;
  }
  const unsubscribe = sessions.subscribe(({ sessionId, event }) => {
    const meta = sessions.get(sessionId);
    const job = meta && computeJob(meta);
    if (!meta || !job || closed) return;
    const publish = (update: Update) => runner.publish(job, update);
    // Strip host-only path prefixes before serialization and chunking, including escaped
    // Windows separators in tool descriptions. The local approval retains the original input.
    const visible = (text: string) => text.replaceAll(meta.cwd, '.').replaceAll(meta.cwd.replaceAll('\\', '/'), '.')
      .replaceAll(JSON.stringify(meta.cwd).slice(1, -1), '.');
    const chunks = (text: string) => visible(text).match(/[\s\S]{1,9000}/gu) ?? [];
    try {
      if (event.type === 'approval.request') {
        const { request } = event;
        if (request.kind !== 'file_change' || request.sessionId !== sessionId || pending.has(request.id)) return;
        const revision = randomUUID();
        const summary = visible(`${request.title}\n${JSON.stringify(request.input, (_, value) => typeof value === 'string' ? visible(value) : value)}`);
        const approval = runner.request(job, { action: 'tool', card: request.id, revision, summary });
        pending.set(request.id, { revision, job, session: sessionId, approval, request });
      } else if (event.type === 'approval.resolved') pending.delete(event.requestId);
      else if (event.type === 'item.upsert') {
        const { item } = event;
        if ((item.kind === 'assistant' && !item.streaming || item.kind === 'user') && item.text) {
          for (const text of chunks(item.text)) publish({ channel: 'session', value: { kind: item.kind, text } });
        }
        if (item.kind === 'tool') {
          publish({ channel: 'session', value: { kind: 'tool', name: item.name, summary: visible(item.title || item.name),
            state: item.status === 'done' || item.status === 'running' ? item.status : 'failed' } });
          if (item.status === 'done') for (const change of item.changes ?? []) {
            if (change.diff) for (const patch of chunks(change.diff)) publish({ channel: 'diff', value: { patch } });
          }
        }
      } else if (event.type === 'status' && (event.status === 'idle' || event.status === 'error')) {
        publish({ channel: 'status', value: { state: event.status === 'error' ? 'failed' : 'done' } });
        void runner.pump().catch(failed);
      }
    } catch { failed(); }
  });
  async function interrupt(matches: (start: Start) => boolean) {
    const sessionsToStop = runner.list().filter(j => j.local && j.phase === 'running' && matches(j.start));
    for (const [id, card] of pending) if (sessionsToStop.some(j => j.start.job === card.job)) pending.delete(id);
    await Promise.all(sessionsToStop.map(async j => { if (j.local) await sessions.stop(j.local); }));
  }
  return {
    runner, answer, requestPublication, requestMerge,
    start: () => runner.configuration().enabled ? runner.pump() : Promise.resolve(),
    async disable() { runner.disable(); await interrupt(() => true); },
    async revoke(grant: string) { runner.revoke(grant); await interrupt(start => start.grant === grant); },
    async unpair(peer: string) { runner.unpair(peer); await interrupt(start => start.peer === peer); },
    async close() {
      closed = true;
      unsubscribe(); detach(); pending.clear();
      try { await runner.drain(); } finally { runner.close(); }
    },
  };
}
