import { createHash, randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { basename, join } from 'node:path';
import { botProjects, type Bot } from '../shared/bots';
import type { BotComputeCommand, BotComputeView, ComputeJob, MachineSettings } from '../shared/bot-compute-view';
import type { AppSettings } from '../shared/types';
import { identity } from './bot-compute';
import { runnerChannel } from './bot-compute-channel';
import { openFallback, type FallbackSettings } from './bot-compute-fallback';
import type { RemoteHost } from './remote/host';
import { ComputeDelivery } from './bot-compute-delivery';
import { directDial, listenCompute, lookupComputeGrant, pairCompute } from './bot-compute-direct';
import { ComputeDispatch, type ComputeDestination } from './bot-compute-dispatch';
import { createComputeHost } from './bot-compute-host';
import { computeGit } from './bot-compute-local';
import { computeChoice, type hostAvailability } from './bot-compute-runtime';
import { ControllerQueue, Snapshot } from './bot-compute-store';
import { openComputeVault } from './bot-compute-vault';
import { projectComputeJob } from './bot-compute-view';
import type { BotService } from './bots/service';
import { git } from './git/exec';
import type { SessionManager } from './session-manager';

type Remote = ComputeDestination & { bot: string; ip: string; port: number; settings: MachineSettings };
type Prefs = { cap: number; port: number; incoming: { peer: string; bot: string }[]; remotes: Remote[];
  fallback?: FallbackSettings; bots: { bot: string; defaultHost?: string; settings: MachineSettings }[] };
class Settings extends Snapshot<Prefs> {
  constructor(file: string) { super(file, 'compute-settings-v1', { cap: 1, port: 0, incoming: [], remotes: [], bots: [] }); }
  get value() { return this.state; }
  edit(change: (draft: Prefs) => void) { const draft = structuredClone(this.state); change(draft); this.commit(draft); }
}
function privateAddress(ip: string) {
  return isIPv4(ip) && /^(?:127|10|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(ip);
}
function override(settings: MachineSettings) {
  const { runtime, model } = settings;
  if (runtime && runtime !== 'pi' && runtime !== 'claude') throw Error('Choose Pi or Claude.');
  const split = model?.indexOf('/') ?? -1;
  if (model && (split < 1 || split === model.length - 1)) throw Error('Use provider/model.');
  return { runtime: runtime as 'pi' | 'claude' | undefined, model: model ? { provider: model.slice(0, split), model: model.slice(split + 1) } : undefined };
}
async function projectOf(root: string) {
  const origin = await git(root, ['remote', 'get-url', 'origin']);
  if (origin.code || origin.truncated || !origin.stdout.trim()) throw Error('Missing origin');
  // Never transmit an origin (which can contain credentials) or the host's filesystem path.
  return createHash('sha256').update(origin.stdout.trim()).digest('hex');
}
interface Dependencies {
  userData: string; bots: BotService; sessions: SessionManager; settings(): AppSettings;
  bot(id: string): Bot | undefined; availability: ReturnType<typeof hostAvailability>;
  choose(roots: readonly string[]): Promise<string | undefined>; failed(): void;
}
export type DesktopCompute = Awaited<ReturnType<typeof openDesktopCompute>>;
export async function openDesktopCompute(deps: Dependencies) {
  const directory = join(deps.userData, 'bot-compute');
  await mkdir(directory, { recursive: true });
  const vault = await openComputeVault(deps.userData);
  const peer = identity(vault.key);
  const prefs = new Settings(join(directory, 'settings.sqlite'));
  const queue = new ControllerQueue(join(directory, 'controller.sqlite'));
  const local = (id: string) => prefs.value.bots.find(b => b.bot === id);
  const remotes = (id: string) => prefs.value.remotes.filter(m => m.bot === id);
  const bot = (id: string) => {
    const b = deps.bot(id);
    if (!b || b.archived) throw Error('Bot unavailable');
    return b;
  };
  const roots = (id: string) => botProjects(bot(id), deps.settings().folders);
  const incoming = (id: string) => prefs.value.incoming.filter(p => p.bot === id);
  let closed = false;
  const ownerOf = (grant: string) => {
    const link = runner.configuration().grants.find(g => g.id === grant);
    return link && prefs.value.incoming.find(p => p.peer === link.peer)?.bot;
  };
  const host = createComputeHost(join(directory, 'host.sqlite'), vault.key, {
    ...deps, binding(grant) {
      const botId = ownerOf(grant);
      const link = runner.configuration().grants.find(g => g.id === grant);
      if (!botId || !link || !roots(botId).includes(link.checkout)) return;
      const saved = local(botId)?.settings ?? {};
      return { botId, ...computeChoice(bot(botId), deps.settings(), override(saved)), hostCap: prefs.value.cap,
        limit: saved.limit, override: !!(saved.model || saved.runtime) };
    },
  });
  const runner = host.runner;
  let windowBot: string | undefined;
  let listener: Awaited<ReturnType<typeof listenCompute>> | undefined;
  let pairing: (NonNullable<BotComputeView['pairing']> & { bot: string; settle(value: string): void }) | undefined;
  let dialing: string | undefined;
  let generation = 0;
  const errors = new Map<string, string>();
  function cancel() {
    generation++;
    pairing?.settle(''); pairing = undefined; dialing = undefined;
    windowBot = undefined; channel.close();
  }
  function compare(id: string, role: 'controller' | 'host', fingerprint: string) {
    if (closed || pairing) throw Error('Pairing busy');
    return new Promise<string>(resolve => {
      const timer = setTimeout(() => { if (pairing?.id === token) cancel(); }, 300000);
      const token = randomUUID();
      pairing = { bot: id, role, id: token, fingerprint, confirmed: false, settle(value) { clearTimeout(timer); resolve(value); } };
    });
  }
  const channel = runnerChannel(runner, vault.key, async (_, fp) => {
    if (!windowBot || !channel.endpoint.pairingOpen()) throw Error('Closed');
    return compare(windowBot, 'host', fp);
  }, deps.failed);
  async function listen() {
    if (listener || closed) return;
    const endpoint = channel.endpoint;
    listener = await listenCompute({ ...endpoint,
      async begin(key, nonce) {
        if (pairing || !windowBot || runner.configuration().peers.includes(key)) throw Error('Unavailable');
        return endpoint.begin(key, nonce);
      },
      async accept(pair, proof, fingerprint) {
        const id = windowBot;
        if (!id || pairing?.bot !== id || !pairing.confirmed) throw Error('Unconfirmed');
        bot(id);
        const receipt = await endpoint.accept(pair, proof, fingerprint);
        try { prefs.edit(s => { s.incoming.push({ bot: id, peer: pair.peer }); }); }
        catch (error) { runner.unpair(pair.peer); throw error; }
        finally { cancel(); }
        return receipt;
      },
    }, '0.0.0.0', prefs.value.port, privateAddress);
    const { port } = listener;
    prefs.edit(s => { s.port = port; });
  }
  let fallback: Awaited<ReturnType<typeof openFallback>> | undefined;
  function client(ip: string, port: number, confirm?: (fp: string) => Promise<string>, pin?: string) {
    if (!privateAddress(ip)) throw Error('Private IPv4 required');
    return vault.client(directDial(ip, port), () => !!pin && !!fallback?.available(pin), async () => {
      if (!pin || !fallback) throw Error('Relay unavailable');
      return fallback.dial(pin);
    },
      async (_, fp) => { if (!confirm) throw Error('Pairing unavailable'); return confirm(fp); });
  }
  const online = new Set<string>();
  const connected = new Set<string>();
  const delivery = new ComputeDelivery(queue, key => {
    const remote = prefs.value.remotes.find(m => m.host === key);
    if (!remote || closed) throw Error('Unpaired');
    return client(remote.ip, remote.port, undefined, key);
  });
  const dispatch = new ComputeDispatch(peer, queue, delivery, id => ({ defaultHost: local(id)?.defaultHost,
    machines: remotes(id).map(m => ({ ...m, override: override(m.settings), limit: m.settings.limit })) }), vault.paired);
  async function discover(remote: Remote) {
    const { host: key, bot: id } = remote;
    const projects: Remote['projects'] = [];
    for (const root of roots(id)) {
      let project: string;
      try { project = await projectOf(root); } catch { continue; }
      const grant = await lookupComputeGrant(client(remote.ip, remote.port, undefined, key), key, project);
      if (grant) projects.push({ root, project, grant, identity: (await computeGit.inspect(root)).identity });
    }
    if (closed || !remotes(id).some(m => m.host === key && m.ip === remote.ip && m.port === remote.port)) return;
    online.add(key);
    if (JSON.stringify(projects) !== JSON.stringify(remote.projects)) prefs.edit(s => {
      const machine = s.remotes.find(m => m.host === key && m.bot === id);
      if (machine) machine.projects = projects;
    });
  }
  async function sync(id: string, job: string) {
    const e = queue.list().find(x => x.start.bot === id && x.start.job === job && x.start.peer === peer);
    const remote = remotes(id).find(m => m.host === e?.start.host);
    if (!e || !remote?.projects.some(p => p.grant === e.start.grant && p.project === e.start.project && roots(id).includes(p.root))) { connected.delete(job); return; }
    try { await delivery.sync(job); connected.add(job); }
    catch { connected.delete(job); }
  }
  let updating: Promise<void> | undefined;
  async function refresh() {
    if (closed) return;
    if (windowBot && !channel.endpoint.pairingOpen()) cancel();
    if (updating) return updating;
    updating = Promise.all(prefs.value.remotes.map(async m => {
      try { await discover(m); } catch { online.delete(m.host); }
      for (const e of queue.list()) {
        if (closed || e.start.bot !== m.bot || e.start.host !== m.host) continue;
        if (online.has(m.host)) await sync(m.bot, e.start.job); else connected.delete(e.start.job);
      }
    })).then(() => undefined).finally(() => { updating = undefined; });
    return updating;
  }
  function view(id: string): BotComputeView {
    const b = bot(id);
    const own = local(id);
    const config = runner.configuration();
    const mine = incoming(id);
    const selection = remotes(id);
    const inherited = (() => { try { return computeChoice(b, deps.settings()); } catch { return undefined; } })();
    const jobs: ComputeJob[] = [];
    for (const e of queue.list()) {
      const s = e.start;
      if (s.bot !== id || s.peer !== peer) continue;
      const m = selection.find(x => x.host === s.host);
      jobs.push(projectComputeJob({ id: s.job, title: s.prompt.split('\n')[0] ?? 'Job', machine: s.host, label: m?.label ?? 'Unpaired',
        delivery: e.receipt ? 'accepted' : e.attempted ? 'attempted' : 'unsent', connected: !!m && connected.has(s.job) }, e.events, !!e.pending, e.missing));
    }
    for (const j of runner.list()) {
      if (ownerOf(j.start.grant) !== id) continue;
      const job = projectComputeJob({ id: j.start.job, title: j.start.prompt.split('\n')[0] ?? 'Job', machine: 'local', label: 'Hosted here',
        delivery: 'accepted', connected: config.enabled }, j.history, !!j.pending.length);
      job.controls = job.controls.filter(c => c === 'answer');
      jobs.push(job);
    }
    const p = pairing?.bot === id ? pairing : undefined;
    return { botId: id, local: 'local', defaultMachine: own?.defaultHost, hosting: !!listener && config.enabled, cap: prefs.value.cap,
      port: listener?.port, problem: errors.get(id), relay: false, relayPeers: [], ...fallback?.view(id), jobs,
      inherited: { runtime: inherited?.runtime ?? b.harness, model: inherited ? `${inherited.model.provider}/${inherited.model.model}` : 'Choose a model', limit: deps.bots.computeScheduler.computeCapacity(id).limit },
      machines: [{ id: 'local', label: 'This PC', online: true, settings: own?.settings ?? {} }, ...selection.map(m => ({ id: m.host, label: m.label,
        online: online.has(m.host), settings: m.settings, unavailable: m.projects.length ? undefined : 'Link the same Git origin on the host' }))],
      pairingWindowExpiresAt: windowBot === id ? channel.expiresAt : undefined,
      pairing: p && { id: p.id, role: p.role, confirmed: p.confirmed, fingerprint: p.fingerprint },
      peers: mine.map(p => ({ id: p.peer, label: `Controller ${p.peer.slice(-10)}`, links: config.grants.filter(g => g.peer === p.peer).map(g => ({ grant: g.id, project: basename(g.checkout), localCheckout: g.checkout })) })),
    };
  }
  async function command(id: string, c: BotComputeCommand) {
    const b = bot(id);
    if (closed) throw Error('Closed');
    errors.delete(id);
    switch (c.kind) {
      case 'hosting': {
        if (!c.enabled) {
          cancel(); listener?.close(); listener = undefined;
          for (const { peer } of prefs.value.incoming) fallback?.remove(peer);
          await host.disable(); return;
        }
        prefs.edit(s => { s.cap = c.cap; });
        runner.enable();
        try { await listen(); await runner.pump(); } catch (error) { listener?.close(); listener = undefined; await host.disable(); throw error; }
        return;
      }
      case 'pairingWindow': {
        if (!listener || dialing || windowBot && windowBot !== id) throw Error('Unavailable');
        cancel(); if (c.open) { channel.open(); windowBot = id; } return;
      }
      case 'confirm': case 'reject': {
        if (!pairing || pairing.id !== c.pairing || pairing.bot !== id || pairing.fingerprint !== c.fingerprint ||
            pairing.role === 'host' && !channel.endpoint.pairingOpen()) throw Error('Expired');
        if (c.kind === 'reject') { cancel(); return; }
        if (pairing.confirmed) throw Error('Already confirmed');
        pairing.confirmed = true; pairing.settle(c.fingerprint); return;
      }
      case 'direct': {
        const match = /^(?:([\w -]{1,40})@)?([\d.]+):(\d{1,5})$/.exec(c.address);
        if (!match?.[2] || !privateAddress(match[2]) || !Number(match[3]) || Number(match[3]) > 65535 || windowBot || dialing || pairing) throw Error('Invalid address or busy');
        const ip = match[2]; const port = Number(match[3]); const label = match[1]?.trim() || ip;
        dialing = id;
        const epoch = ++generation;
        const connection = client(ip, port, async fp => {
          if (generation !== epoch) throw Error('Expired');
          return compare(id, 'controller', fp);
        });
        void pairCompute({ ...connection, save: async (pair, proof) => {
          if (generation !== epoch || prefs.value.remotes.some(m => m.host === pair.host)) throw Error('Duplicate');
          bot(id);
          await connection.save(pair, proof);
          if (generation !== epoch) { await vault.unpair(pair.host); throw Error('Cancelled'); }
          prefs.edit(s => { s.remotes.push({ bot: id, host: pair.host, label, ip, port, projects: [], settings: {} }); });
        } }).catch(() => { if (generation === epoch) errors.set(id, 'Pairing failed. Check the address and open a new pairing window.'); })
          .finally(() => { if (generation === epoch) cancel(); });
        return;
      }
      case 'link': {
        if (!listener || !incoming(id).some(p => p.peer === c.peer)) throw Error('Unknown controller');
        const root = await deps.choose(roots(id));
        if (!root) return;
        if (!roots(id).includes(root) || !incoming(id).some(p => p.peer === c.peer)) throw Error('Invalid checkout');
        const project = await projectOf(root);
        if (runner.lookupGrant(c.peer, project)) throw Error('Already linked');
        await runner.link(c.peer, project, root); return;
      }
      case 'revoke': if (ownerOf(c.grant) !== id) throw Error('Invalid grant'); await host.revoke(c.grant); return;
      case 'unpair': {
        if (incoming(id).some(p => p.peer === c.peer)) {
          await host.unpair(c.peer); prefs.edit(s => { s.incoming = s.incoming.filter(p => p.peer !== c.peer); });
        } else if (remotes(id).some(m => m.host === c.peer)) {
          await vault.unpair(c.peer); prefs.edit(s => { s.remotes = s.remotes.filter(m => m.host !== c.peer); });
        } else throw Error('Unknown peer');
        fallback?.remove(c.peer);
        return;
      }
      case 'settings': case 'default': case 'start': {
        const target = view(id).machines.find(m => m.id === c.machine);
        if (!target) throw Error('Unknown target');
        if (c.kind === 'start') {
          if (target.unavailable || !b.chatSessionId) throw Error('Unavailable');
          return deps.sessions.sendComputeTurn(b.chatSessionId, c.prompt, target.id);
        }
        prefs.edit(s => {
          let mine = s.bots.find(p => p.bot === id);
          if (!mine) { mine = { bot: id, settings: {} }; s.bots.push(mine); }
          if (c.kind === 'default') mine.defaultHost = target.id;
          else {
            const choice = computeChoice(b, deps.settings(), override(c.settings));
            if (!['pi', 'claude'].includes(choice.runtime)) throw Error('Unsupported runtime');
            if (target.id === 'local') mine.settings = c.settings;
            else {
              const remote = s.remotes.find(m => m.bot === id && m.host === target.id);
              if (!remote) throw Error('Unknown target');
              remote.settings = c.settings;
            }
          }
        });
        if (c.kind === 'settings' && c.machine === 'local' && listener) await runner.pump();
        return;
      }
      case 'relay':
        if (!fallback) throw Error('Unavailable');
        await fallback.toggle(c.enabled); return;
      case 'pairRelay':
        if (!fallback) throw Error('Unavailable');
        fallback.select(id, c.peer); return;
      case 'resolve': throw Error('Unavailable');
      case 'answer': case 'cancel': case 'followUp': case 'resume': case 'retarget': case 'stop': break;
    }
    const matches = view(id).jobs.filter(j => j.id === c.job);
    const job = matches[0];
    if (!job || matches.length !== 1) throw Error('Unknown job');
    if (c.kind === 'answer') {
      if (!job.connected || !job.controls.includes('answer') || !job.history.some(e => e.kind === 'approval' && !e.result && e.approval === c.approval)) throw Error('Invalid answer');
      if (job.machine === 'local') { runner.answer(job.id, c.approval, c.allow); await runner.pump(); return; }
      queue.control(job.id, { kind: 'answer', approval: c.approval, allow: c.allow });
    } else if (job.machine === 'local') throw Error('Use controller');
    else if (c.kind === 'cancel') return queue.cancel(c.job);
    else if (c.kind === 'retarget') {
      const entry = queue.list().find(e => e.start.job === job.id);
      if (!entry) throw Error('Unknown job');
      const target = remotes(id).find(m => m.host === c.machine);
      const links = target?.projects.filter(p => p.project === entry.start.project);
      if (!target || links?.length !== 1 || !links[0] || !await vault.paired(target.host)) throw Error('Unavailable');
      queue.retarget(job.id, target.host, links[0].grant);
    } else if (c.kind === 'stop' || c.kind === 'followUp') {
      if (!job.connected || !job.controls.includes(c.kind)) throw Error('Unsupported control');
      await dispatch.job(id, `compute_${job.id}`, c.kind === 'stop' ? 'stop' : 'message', 'prompt' in c ? c.prompt : undefined);
      return;
    }
    await sync(id, job.id);
  }
  if (runner.configuration().enabled) {
    try { await listen(); await host.start(); }
    catch { listener?.close(); listener = undefined; await host.disable(); deps.failed(); }
  }
  const timer = setInterval(() => { void refresh().catch(deps.failed); }, 2000);
  timer.unref();
  let commands = Promise.resolve();
  return { dispatch, view, async attachRelay(remote: RemoteHost, open: (url: string) => Promise<void>) {
    if (closed || fallback) throw Error('Relay unavailable');
    fallback = await openFallback(deps.userData, remote, open, channel.endpoint, () => prefs.value.fallback,
      value => prefs.edit(s => { s.fallback = value; }), id => [
        ...prefs.value.remotes.filter(m => !id || m.bot === id).map(m => ({ pin: m.host, incoming: false, label: m.label })),
        ...prefs.value.incoming.filter(p => !id || p.bot === id).map(p => ({ pin: p.peer, incoming: true, label: `Controller ${p.peer.slice(-10)}` })),
      ]);
    if (closed) fallback.close();
  },
  resumeRelay() { if (prefs.value.fallback) void fallback?.resume().catch(deps.failed); },
  command(id: string, action: BotComputeCommand) {
    const next = commands.then(() => command(id, action));
    commands = next.catch(deps.failed);
    return next;
  }, async close() {
    closed = true; clearInterval(timer); cancel(); listener?.close(); fallback?.close();
    await commands; await updating; await host.close(); queue.close(); prefs.close();
  } };
}
