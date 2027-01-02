import { randomUUID } from 'node:crypto';
import type { Bot } from '../shared/bots';
import type { AppSettings } from '../shared/types';
import { computeChoice } from './bot-compute-runtime';
import { computeGit } from './bot-compute-local';
import { git } from './git/exec';
import type { ComputeDelivery } from './bot-compute-delivery';
import type { ControllerQueue } from './bot-compute-store';

/** Local settings only. Offline is a valid destination; a removed pin or grant is not. */
export type ComputeDestination = {
  host: string; label: string; aliases?: string[];
  override?: Parameters<typeof computeChoice>[2]; limit?: number;
  projects: { root: string; identity: string; project: string; grant: string }[];
};
type Selection = { machines: ComputeDestination[]; defaultHost?: string };
type Turn = { item: string; bot: string; host?: string; blocked?: string; machine?: ComputeDestination };
const clarify = 'Choose one machine in the picker or say “Run on <machine>: <task>”. No job was started.';

/** Deliberately narrow affirmative grammar. Never use tool arguments, model-authored briefs,
 * quoted examples, partial device labels or a previous turn as machine authority. */
function resolveTurn(bot: string, item: string, text: string, settings: Selection, picked?: string): Turn {
  const blocked = { bot, item, blocked: clarify };
  const aliases = new Map<string, Set<string>>();
  function add(label: string, host: string) {
    const name = label.trim().toLowerCase();
    if (!name) return;
    const ids = aliases.get(name) ?? new Set<string>();
    aliases.set(name, ids.add(host));
  }
  for (const name of ['local', 'locally', 'this computer', 'this pc']) add(name, 'local');
  for (const m of settings.machines) for (const name of [m.label, ...m.aliases ?? []]) add(name, m.host);
  const words = text.trim().toLowerCase().replace(/[\t ]+/g, ' ');
  const local = /^(?:please )?(?:run|execute|start|do)(?: this| it)? locally[:,.\n] *([\s\S]+)$/.exec(words);
  const prefix = /^(?:please\s+)?(?:(?:run|execute|start|do)(?: (?:this|it|the job|this job))? on|use) (?:my |the )?([^:,.!\n]+?)(?:[:,.\n]| to )\s*([\s\S]+)$/.exec(words);
  const suffix = /^(.*)\s+(?:on (?:my |the )?([^\n,.!?]+)|(?:run )?(locally))[.!]?$/.exec(words);
  const risky = (value: string) => /\b(?:on|using|via|use|to)\s+(?:(?:the|my|your|this)\s+)?(?:mac\w*|pc|local\w*|remote\w*|desktop|laptop|host|machine|computer)\b|\b(?:run|execute|start|do)(?: (?:this|it|the job|this job))? on\b|\blocally\b/i.test(value) ||
    [...aliases.keys()].some(name => value.includes(`on ${name}`) || value.includes(`use ${name}`));
  let explicit: string | undefined;
  if (local) {
    if (!local[1] || risky(local[1])) return blocked;
    explicit = 'locally';
  } else if (prefix?.[1] && (aliases.has(prefix[1].trim()) || risky(words))) {
    if (!prefix[2] || risky(prefix[2]) || /^(?:or|and|instead|not|unless|if)\b/.test(prefix[2])) return blocked;
    explicit = prefix[1];
  } else if (suffix && (risky(words) || aliases.has(suffix[2]?.trim() ?? ''))) {
    if (!/^(?:please )?(?:run|execute|start|do|build|test)\b/.test(words) || !suffix[1] || risky(suffix[1]) || /\b(?:not|never|avoid|instead|or|if|whether|don't|don’t)\b|["`“”]/.test(words)) return blocked;
    explicit = suffix[2] ?? suffix[3];
  } else if (risky(words) || /^(?:please )?(?:run|execute|start|do)\b[^\n]*\bon\s+/.test(words)) return blocked;
  const matches = explicit && aliases.get(explicit.trim());
  if (explicit && (!matches || matches.size !== 1)) return blocked;
  const named = matches ? [...matches][0] : undefined;
  if (named && picked && named !== picked) return blocked;
  const host = named ?? picked ?? settings.defaultHost ?? 'local';
  if (host === 'local') return { bot, item, host };
  const machines = settings.machines.filter(m => m.host === host);
  return machines.length === 1 ? { bot, item, host, machine: structuredClone(machines[0]) } : blocked;
}

export class ComputeDispatch {
  private readonly turns = new Map<string, Turn>();
  constructor(private readonly peer: string, private readonly queue: ControllerQueue, private readonly delivery: ComputeDelivery,
    private readonly selection: (bot: string) => Selection, private readonly paired: (host: string) => Promise<boolean>) {}

  typed(bot: string, item: string, text: string, picked?: string) {
    this.turns.set(item, resolveTurn(bot, item, text, this.selection(bot), picked));
    if (this.turns.size > 256) {
      const first = this.turns.keys().next();
      if (!first.done) this.turns.delete(first.value);
    }
  }
  intent(bot: string, item: string): Turn {
    const turn = this.turns.get(item);
    if (!turn || turn.bot !== bot) return { bot, item, blocked: clarify };
    return turn;
  }
  async start(bot: Bot, item: string | undefined, root: string, title: string, brief: string, settings: AppSettings,
    unsupported: boolean, current: () => boolean) {
    if (!item) {
      const { defaultHost } = this.selection(bot.id);
      if (defaultHost && defaultHost !== 'local') throw Error('Ask the user to start this paired job in a new message.');
      return;
    }
    const turn = this.intent(bot.id, item);
    if (turn.blocked) throw Error(turn.blocked);
    if (turn.host === 'local') return;
    const machine = turn.machine;
    if (!machine || unsupported) throw Error('Paired jobs require a linked project at HEAD without a dependency, base or effort override.');
    const links = machine.projects.filter(p => p.root === root);
    const link = links[0];
    if (!link || links.length !== 1) throw Error('Link this project exactly once on the selected machine.');
    const { runtime, model } = computeChoice(bot, settings, machine.override);
    if (runtime !== 'pi' && runtime !== 'claude') throw Error('Choose Pi or Claude explicitly. Antigravity cannot enforce checkout-only access.');
    const checkout = await computeGit.inspect(root);
    const head = await git(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const commit = head.stdout.trim();
    if (head.code !== 0 || head.truncated || !commit || link.identity !== checkout.identity || !await this.paired(machine.host) || !current() || this.turns.get(item) !== turn ||
        !this.selection(bot.id).machines.some(m => m.host === machine.host && m.projects.some(p => p.root === root && p.identity === link.identity && p.grant === link.grant && p.project === link.project))) {
      throw Error('The turn, pairing or project link changed. Confirm the target again.');
    }
    const job = randomUUID();
    this.queue.enqueue({ version: 1, kind: 'start', host: machine.host, peer: this.peer, job, grant: link.grant, project: link.project,
      bot: bot.id, commit, runtime, provider: model.provider, model: model.model, ...(machine.limit ? { limit: machine.limit } : {}), prompt: `${title}\n\n${brief}` });
    return this.send(job);
  }
  private async send(job: string) {
    let disconnected = false;
    try { await this.delivery.sync(job); } catch { disconnected = true; }
    const entry = this.queue.list().find(e => e.start.job === job);
    if (!entry) throw Error('Compute job was cancelled');
    const state = !entry.receipt ? 'queued; acceptance not confirmed' : entry.pending ? 'control queued; not confirmed' : 'accepted';
    const offline = !entry.attempted ? ' Relay unavailable. Reconnect directly to the paired machine.' : disconnected ? ' Reconnecting to the original machine.' : '';
    return `compute_${job}: ${state}.${offline} Do not start a replacement.`;
  }
  private entries(bot: string) { return this.queue.list().filter(e => e.start.bot === bot && e.start.peer === this.peer); }
  lines(bot: string) {
    return this.entries(bot).map(({ start, receipt, pending }) => `compute_${start.job} ${JSON.stringify(start.prompt.split('\n')[0])} on ${this.selection(bot).machines.find(m => m.host === start.host)?.label ?? 'original paired machine'}: ${!receipt ? 'queued' : pending ? 'control pending' : 'accepted'}`);
  }
  async job(bot: string, id: string, op: 'read' | 'message' | 'stop', text?: string) {
    const entry = this.entries(bot).find(e => `compute_${e.start.job}` === id);
    if (!entry) throw Error('There is no such paired job.');
    const { host, job } = entry.start;
    if (op === 'read') return JSON.stringify({ cursor: entry.cursor, missing: entry.missing, accepted: !!entry.receipt,
      events: entry.events.slice(-10).map(e => e.kind === 'event' ? { channel: e.channel, payload: e.payload.slice(0, 2000) } : { kind: e.kind }) });
    if (op === 'stop' && !entry.attempted) { this.queue.cancel(job); return 'Cancelled before delivery.'; }
    if (!await this.paired(host) || !this.selection(bot).machines.some(m => m.host === host && m.projects.some(p => p.grant === entry.start.grant && p.project === entry.start.project))) {
      throw Error('Original machine or project link unavailable. No other machine was used.');
    }
    if (op === 'stop') this.queue.control(job, { kind: 'stop' });
    else {
      if (!text) throw Error('Give the follow-up text.');
      this.queue.control(job, { kind: 'followUp', prompt: text });
    }
    return this.send(job);
  }
}
