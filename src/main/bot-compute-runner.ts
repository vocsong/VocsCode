import { randomUUID, type KeyObject } from 'node:crypto';
import { computeReply, computeRequest, type ComputeReply, type Pairing } from '../shared/bot-compute';
import { update, type Start, type Update } from '../shared/bot-compute-runner';
import { ComputeHost } from './bot-compute';
import type { CheckoutService, Decision, HostPolicy, LocalJobs } from './bot-compute-ports';
import { Snapshot } from './bot-compute-store';
import type { Published } from './bot-compute-pr';
export { ControllerQueue } from './bot-compute-store';

type Command = { kind: 'stop' } | { kind: 'followUp'; prompt: string } | { kind: 'answer'; approval: string; allow: boolean; byHost?: true };
type Job = {
  start: Start; phase: 'queued' | 'launching' | 'running' | 'ended'; local?: string; tree?: string; branch?: string;
  published?: Published;
  history: ComputeReply[]; cursor: number; cards: Record<string, Decision>;
  pending: Command[]; uncertain?: Command; stopClaimed?: boolean; lastControl?: string;
};
type State = { host: ReturnType<ComputeHost['snapshot']>; links: Record<string, string>; jobs: Job[] };
function scope({ version, peer, host, job, grant }: Start) { return { version, peer, host, job, grant }; }
function event(j: Job, input: Update) {
  const { channel, value } = update.parse(input);
  const payload = JSON.stringify(value);
  if (j.history.at(-1)?.kind === 'event' && channel === 'status') {
    const last = j.history.at(-1);
    if (last?.kind === 'event' && last.channel === channel && last.payload === payload) return;
  }
  append(j, { kind: 'event', channel, payload });
}
function append(j: Job, fields: object) {
  const frame = computeReply.parse({ ...scope(j.start), ...fields, cursor: ++j.cursor, at: Date.now() });
  j.history = [...j.history, frame].slice(-256);
}
function find(state: State, id: string) {
  const j = state.jobs.find(item => item.start.job === id);
  if (!j) throw Error('Unknown compute job');
  return j;
}

/** Call pump on startup, admission/control and local scheduler changes, not on PC heartbeats. */
export class HostRunner extends Snapshot<State> {
  private host: ComputeHost;
  private tail = Promise.resolve();
  constructor(path: string, key: string, private policy: HostPolicy, private jobs: LocalJobs, private git: CheckoutService) {
    super(path, `host-v1:${key}`, { host: new ComputeHost(key).snapshot(), links: {}, jobs: [] });
    this.host = new ComputeHost(key, this.state.host);
  }
  // No await in a transaction. Discard pending pairing too on a failed mutation.
  private write<T>(fn: (s: State) => T) {
    const draft = structuredClone(this.state);
    try {
      const result = fn(draft);
      draft.host = this.host.snapshot();
      this.commit(draft);
      return structuredClone(result);
    } catch (error) {
      this.host = new ComputeHost(this.state.host.host, this.state.host);
      throw error;
    }
  }
  list() { return structuredClone(this.state.jobs); }
  configuration() { return this.host.snapshot(); }
  enable() { this.write(() => this.host.enable()); }
  disable() { this.write(s => { this.host.disable(); s.links = {}; }); }
  begin(peer: string, nonce: string) { return this.host.begin(peer, nonce); }
  accept(pair: Pairing, proof: string, key: KeyObject, compared: string) {
    return this.write(() => this.host.accept(pair, proof, key, compared));
  }
  unpair(peer: string) { this.write(s => {
    for (const g of s.host.grants) if (g.peer === peer) delete s.links[g.id];
    this.host.unpair(peer);
  }); }
  revoke(grant: string) { this.write(s => { this.host.revoke(grant); delete s.links[grant]; }); }
  /** Peer comes from the authenticated channel, never the request body. */
  lookupGrant(peer: string, project: string): string | undefined {
    const { enabled, peers, grants } = this.state.host;
    if (!enabled || !peers.includes(peer)) return undefined;
    const [match, duplicate] = grants.filter(g => g.peer === peer && g.project === project);
    if (!match || duplicate || !this.state.links[match.id]) return undefined;
    return this.host.authorize(peer, match.id).id;
  }
  async link(peer: string, project: string, path: string) {
    const link = await this.git.inspect(path);
    return this.write(s => {
      const grant = this.host.grant(peer, project, link.checkout);
      s.links[grant] = link.identity;
      return grant;
    });
  }
  private check(j: Job, op: 'launch' | 'control' | 'event') {
    const { peer, grant } = j.start;
    const link = this.host.authorize(peer, grant);
    this.policy.check(structuredClone(j.start), op);
    const identity = this.state.links[grant];
    if (!identity) throw Error('Unlinked checkout');
    return { checkout: link.checkout, identity };
  }
  /** Replay only the last durable acknowledgement, never re-admit or repeat the effect. */
  priorControl(peer: string, raw: unknown): ComputeReply | undefined {
    const request = computeRequest.parse(raw);
    if (!('seq' in request) || request.peer !== peer) return;
    const j = find(this.state, request.job);
    if (j.lastControl !== JSON.stringify(request)) return;
    this.check(j, 'control');
    return { ...scope(j.start), kind: 'applied', seq: request.seq };
  }
  receive(peer: string, raw: unknown) {
    const request = computeRequest.parse(raw);
    if (request.kind === 'resume') {
      this.host.receive(peer, request);
      return this.history(peer, request.job, request.after);
    }
    return this.write(s => {
      const { reply, effect } = this.host.receive(peer, request);
      if (!effect) return reply;
      if (request.kind === 'start') {
        const j: Job = { start: request, phase: 'queued', cursor: 0, history: [], cards: {}, pending: [] };
        this.check(j, 'launch');
        event(j, { channel: 'status', value: { state: 'queued' } });
        s.jobs.push(j);
      } else {
        const job = find(s, request.job);
        this.queue(job, request);
        job.lastControl = JSON.stringify(request);
      }
      return reply;
    });
  }
  private queue(j: Job, command: Command) {
    this.check(j, 'control');
    if (j.phase === 'ended' || j.stopClaimed || j.uncertain?.kind === 'stop' || j.pending.some(c => c.kind === 'stop')) throw Error('Job closed');
    if (command.kind === 'stop' && j.phase === 'queued') {
      j.phase = 'ended';
      event(j, { channel: 'status', value: { state: 'stopped' } });
    } else {
      if (command.kind !== 'stop' && j.phase !== 'running') throw Error('Job not running');
      if (command.kind === 'stop') j.pending = [command];
      else j.pending.push(command);
    }
  }
  answer(job: string, approval: string, allow: boolean) {
    this.write(s => {
      this.host.resolveApproval(job, approval);
      this.queue(find(s, job), { kind: 'answer', approval, allow, byHost: true });
    });
  }
  request(job: string, card: Decision) {
    return this.write(s => {
      const j = find(s, job);
      this.check(j, 'event');
      if (j.phase !== 'running' || !card.card || !card.revision) throw Error('Invalid decision');
      if (Object.values(j.cards).some(c => c.card === card.card && c.revision === card.revision)) throw Error('Duplicate card');
      const approval = randomUUID();
      this.host.awaitApproval(job, approval);
      j.cards[approval] = structuredClone(card);
      append(j, { kind: 'approval', approval, action: card.action, summary: card.summary });
      return approval;
    });
  }
  recordPublication(job: string, pr: Published) {
    this.write(s => {
      const j = find(s, job);
      this.check(j, 'event');
      if (!j.local || j.phase !== 'running' || j.branch !== pr.branch || j.published) throw Error('Invalid publication');
      j.published = structuredClone(pr);
      event(j, { channel: 'pr', value: { url: pr.url } });
    });
  }
  publish(job: string, input: Update) {
    this.write(s => {
      const j = find(s, job);
      this.check(j, 'event');
      event(j, input);
    });
  }
  history(peer: string, job: string, after: number) {
    const j = find(this.state, job);
    if (peer !== j.start.peer) throw Error('Wrong peer');
    this.check(j, 'event');
    if (!Number.isSafeInteger(after) || after > j.cursor || after < j.cursor - j.history.length) throw Error('Cursor outside retained history');
    return structuredClone(j.history.filter(frame => 'cursor' in frame && frame.cursor > after));
  }
  authorizeSession(id: string, session: string, cwd: string) {
    const j = find(this.state, id);
    if (j.tree !== cwd || j.phase === 'ended' || j.stopClaimed || j.pending.some(c => c.kind === 'stop') ||
        (j.phase !== 'launching' && j.local !== session)) throw Error('Inactive compute session');
    this.check(j, 'control');
    return structuredClone(j.start);
  }
  pump() {
    const run = this.tail.then(async () => {
      for (const { start, phase } of this.list()) {
        try {
          if (phase === 'queued' && this.policy.reserve) await this.policy.reserve(start, () => this.advance(start.job));
          else await this.advance(start.job);
        }
        catch {
          this.write(s => event(find(s, start.job), { channel: 'status', value: { state: 'blocked', detail: 'Check host policy, checkout or local job state' } }));
        }
      }
    });
    // A storage failure fences all further dispatch until the store is reopened.
    this.tail = run;
    return run;
  }
  async drain() { await this.tail; }
  private hasCapacity(j: Job) {
    const { limit, inheritedLimit, hostCap } = this.policy.settings(structuredClone(j.start));
    const active = this.state.jobs.filter(x => x.phase === 'launching' || (x.phase === 'running' &&
      (!x.local || x.stopClaimed || x.uncertain || !this.policy.settled?.(x.local))));
    const cap = limit ?? inheritedLimit;
    return [cap, hostCap].every(Number.isSafeInteger) && active.length < hostCap &&
      active.filter(x => x.start.bot === j.start.bot && x.start.peer === j.start.peer).length < cap;
  }
  private async advance(id: string) {
    const j = find(this.state, id);
    if (j.phase === 'ended') return;
    if (j.phase === 'queued') {
      const link = this.check(j, 'launch');
      if (!this.hasCapacity(j)) return;
      const { runtime, model } = this.policy.settings(structuredClone(j.start));
      const start = { ...j.start, runtime: runtime ?? j.start.runtime, model: model ?? j.start.model };
      const effective = { ...j, start };
      this.check(effective, 'launch');
      const missing = await this.policy.unavailable(structuredClone(start));
      if (missing) {
        const detail = missing === 'sign-in' ? 'Host needs sign-in. Sign in on the host and retry, or select another approved host model.'
          : missing === 'model' ? 'Host needs a model. Choose the exact installed provider and model in machine settings, then retry.'
          : 'Host needs a restricted runtime. Install or select Pi or Claude on the host, then retry. Antigravity cannot enforce checkout-only tools.';
        this.publish(id, { channel: 'status', value: { state: 'blocked', detail } });
        return;
      }
      this.check(effective, 'launch');
      if (find(this.state, id).phase !== 'queued') return;
      const tree = await this.git.prepare(link, structuredClone(start));
      const authorize = () => {
        this.check(effective, 'launch');
        const current = find(this.state, id);
        if (current.phase === 'ended' || current.pending.some(c => c.kind === 'stop')) throw Error('Launch cancelled');
      };
      authorize();
      if (find(this.state, id).phase !== 'queued') return;
      this.write(s => {
        const draft = find(s, id);
        draft.phase = 'launching';
        draft.tree = tree.path;
        draft.branch = tree.branch;
        draft.start = structuredClone(start);
      });
      const local = await this.jobs.startRestricted(structuredClone(start), tree, authorize);
      const bound = find(this.state, id).local;
      if (bound && bound !== local) throw Error('Compute session changed');
      if (!bound) this.attach(id, local, false);
    } else {
      const existing = await this.jobs.lookup(id);
      if (!existing || (j.local && existing.id !== j.local)) throw Error('Ambiguous local launch');
      if (existing.ended || !j.local) this.attach(id, existing.id, existing.ended);
    }
    while (true) {
      const current = find(this.state, id);
      if (current.stopClaimed || current.uncertain?.kind === 'stop') return;
      // Older snapshots appended stop behind work blocked by an ambiguous dispatch.
      const command = current.pending.find(c => c.kind === 'stop') ?? current.pending[0];
      if (current.phase !== 'running' || !current.local || !command) return;
      if (current.uncertain && command.kind !== 'stop') return;
      if (command.kind === 'followUp' && this.policy.canFollowUp &&
          (!this.policy.canFollowUp(structuredClone(current.start), current.local) || !this.hasCapacity(current))) return;
      this.check(current, 'control');
      this.write(s => {
        const draft = find(s, id);
        if (command.kind === 'stop') {
          // Fence further controls without releasing capacity until lookup confirms exit.
          draft.stopClaimed = true;
          draft.pending = [];
        } else draft.pending.shift();
        draft.uncertain = command;
      });
      if (command.kind === 'answer') {
        const card = current.cards[command.approval];
        if (!card) throw Error('Unknown approval');
        await this.jobs.decide(current.local, structuredClone(card), command.allow);
      }
      else if (command.kind === 'stop') await this.jobs.stop(current.local, true);
      else await this.jobs.message(current.local, command.prompt, { byUser: true });
      this.write(s => {
        const draft = find(s, id);
        delete draft.uncertain;
        if (command.kind === 'answer') event(draft, { channel: 'session', value: { kind: 'decision', approval: command.approval, allow: command.allow, ...(command.byHost ? { byHost: true } : {}) } });
      });
      // An already idle session emits no further status event to wake the scheduler.
      if (command.kind === 'stop') {
        const confirmed = await this.jobs.lookup(id);
        if (confirmed?.ended && confirmed.id === current.local) this.attach(id, current.local, true);
        return;
      }
    }
  }
  /** Persist the session before the first turn can emit a tool request. */
  bindSession(id: string, local: string) {
    const j = find(this.state, id);
    if (j.phase !== 'launching' || j.local || !local) throw Error('Invalid compute binding');
    this.check(j, 'launch');
    this.attach(id, local, false);
  }
  private attach(id: string, local: string, ended: boolean) {
    this.write(s => {
      const j = find(s, id);
      j.local = local;
      j.phase = ended ? 'ended' : 'running';
      event(j, { channel: 'status', value: { state: ended ? (j.stopClaimed ? 'stopped' : 'done') : 'running' } });
    });
  }
}
