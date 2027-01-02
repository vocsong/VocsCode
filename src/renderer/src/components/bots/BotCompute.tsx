import * as React from 'react';
import type { BotComputeCommand, BotComputePort, BotComputeView, ComputeJob, ComputeMachine } from '../../../../shared/bot-compute-view';
import './bot-compute.css';

type Send = (command: BotComputeCommand) => Promise<boolean>;
type Panel = { view: BotComputeView; send: Send };
const absent = () => null;
const idle = () => () => {};

export function BotCompute({ port, botId }: { port?: BotComputePort; botId: string }) {
  const view = React.useSyncExternalStore(port?.subscribe ?? idle, port?.snapshot ?? absent);
  if (!port || !view || view.botId !== botId) return null;
  return <Workspace key={botId} view={view} port={port} />;
}

function Workspace({ view, port }: { view: BotComputeView; port: BotComputePort }) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const send: Send = async command => {
    setBusy(true);
    setError('');
    try {
      await port.command(view.botId, command);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Action failed. Check the machine and try again.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return <fieldset className="compute" disabled={busy} aria-label="Bot compute" aria-busy={busy}>
    {(error || view.problem) && <div role="alert">{error || view.problem}</div>}
    <Request view={view} send={send} />
    <details><summary>Machine settings</summary>
      <Settings view={view} send={send} />
    </details>
    {view.jobs.map(job => <Job key={job.id} job={job} view={view} send={send} />)}
  </fieldset>;
}

function options(machines: ComputeMachine[]) {
  return machines.map(m => <option key={m.id} value={m.id}>{m.label} · {m.id}{!m.online && ' · Offline'}</option>);
}

function Request({ view, send }: Panel) {
  const [override, choose] = React.useState<string>();
  const [prompt, edit] = React.useState('');
  if (view.ambiguous) return <RequestForm key={view.ambiguous.request} view={view} send={send} />;
  return <RequestForm view={view} send={send} draft={{ override, choose, prompt, edit }} />;
}

type Draft = { override: string | undefined; choose: (id?: string) => void; prompt: string; edit: (text: string) => void };

function RequestForm({ view, send, draft }: Panel & { draft?: Draft }) {
  const { ambiguous } = view;
  const [candidate, select] = React.useState('');
  const id = draft ? draft.override ?? view.defaultMachine ?? view.local : candidate;
  const prompt = draft?.prompt ?? '';
  const machines = view.machines.filter(m => !ambiguous || ambiguous.candidates.includes(m.id));
  const target = machines.find(m => m.id === id);
  return <form onSubmit={async e => {
    e.preventDefault();
    if (!target || target.unavailable) return;
    if (ambiguous) await send({ kind: 'resolve', request: ambiguous.request, machine: id });
    else if (prompt.trim() && await send({ kind: 'start', machine: id, prompt })) {
      draft?.edit('');
      draft?.choose();
    }
  }}>
    {ambiguous ? <div role="status">Which machine did you mean? {ambiguous.prompt}</div> :
      <label>Task<textarea required value={prompt} onChange={e => draft?.edit(e.target.value)} /></label>}
    <label>Run on<select value={target?.id ?? ''} onChange={e => draft ? draft.choose(e.target.value) : select(e.target.value)}>
      <option disabled value="">Choose a machine</option>{options(machines)}
    </select></label>
    <div role="status">{!target ? 'Select a machine before sending.' : target.unavailable ? `Unavailable: ${target.unavailable}. Check sign-in or change machine settings.` :
      <>{target.settings.runtime || view.inherited.runtime} · {target.settings.model || view.inherited.model}
        {!target.online && ' · Offline. Queued here until it reconnects. No fallback.'}</>}</div>
    <button disabled={!target || !!target.unavailable || (!ambiguous && !prompt.trim())}>{target?.online ? 'Run' : 'Queue'} on {target?.label ?? 'machine'}</button>
  </form>;
}

export function pairingState(view: Pick<BotComputeView, 'hosting' | 'pairingWindowExpiresAt' | 'pairing'>, now: number) {
  const expires = view.hosting ? view.pairingWindowExpiresAt ?? 0 : 0;
  const open = expires > now;
  return { expires, open, pairing: view.pairing?.role === 'host' && !open ? undefined : view.pairing };
}

function Settings({ view, send }: Panel) {
  const [address, setAddress] = React.useState('');
  const deadline = view.pairingWindowExpiresAt ?? 0;
  const subscribe = React.useCallback((refresh: () => void) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return idle();
    const timer = window.setTimeout(refresh, remaining + 1);
    return () => window.clearTimeout(timer);
  }, [deadline]);
  const expired = React.useSyncExternalStore(subscribe, () => Date.now() >= deadline);
  const { expires, open, pairing } = pairingState(view, expired ? deadline : 0);
  const selected = view.defaultMachine ?? view.local;
  return <>
    <label>Default for this bot<select value={selected} onChange={e => send({ kind: 'default', machine: e.target.value })}>
      {!view.machines.some(m => m.id === selected) && <option disabled value={selected}>Unavailable</option>}
      {options(view.machines)}
    </select></label>
    {view.machines.map(m => <details key={m.id}><summary>{m.label} · overrides</summary>
      <form key={JSON.stringify(m.settings)} onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const field = (name: string) => String(data.get(name)).trim();
        void send({ kind: 'settings', machine: m.id, settings: {
          runtime: field('runtime') || undefined, model: field('model') || undefined, limit: Number(field('limit')) || undefined,
        } });
      }}>
        {m.id === view.local ? 'For jobs hosted here. ' : ''}Leave blank to inherit. Use pi or claude and provider/model.
        {(['runtime', 'model', 'limit'] as const).map(key => <label key={key}>{key === 'limit' ? 'Concurrent jobs' : key}
          <input name={key} type={key === 'limit' ? 'number' : 'text'} min="1" defaultValue={m.settings[key]} placeholder={String(view.inherited[key])} />
        </label>)}
        <button>Save overrides</button>
        {m.id !== view.local && <button type="button" onClick={() => send({ kind: 'unpair', peer: m.id })}>Forget host</button>}
      </form>
    </details>)}
    <h3>This machine · {view.hosting ? 'Hosting' : 'Hosting off'}</h3>
    {view.port && <p>Private IPv4 · port {view.port}</p>}
    Paired bots use this machine’s tools and credentials. A checkout does not isolate shell access.
    <form key={view.cap} onSubmit={e => {
      e.preventDefault();
      void send({ kind: 'hosting', enabled: true, cap: Number(new FormData(e.currentTarget).get('cap')) });
    }}>
      <label>Maximum remote jobs across bots<input required min="1" type="number" name="cap" defaultValue={view.cap} /></label>
      <button>{view.hosting ? 'Save host limit' : 'Enable hosting'}</button>
      {view.hosting && <button type="button" onClick={() => send({ kind: 'hosting', enabled: false, cap: view.cap })}>Disable hosting</button>}
    </form>
    <h3>Incoming pairing</h3>
    <div role="status">{open ? `Open until ${new Date(expires).toLocaleTimeString()}` : 'Pairing closed'}</div>
    {view.hosting && <button onClick={() => send({ kind: 'pairingWindow', open: !open })}>
      {open ? 'Close pairing window' : 'Open pairing window'}
    </button>}
    <h3>Connect to another host</h3>
    Open a temporary pairing window on the host first.
    <form onSubmit={e => { e.preventDefault(); if (address.trim()) void send({ kind: 'direct', address: address.trim() }); }}>
      <label>LAN or private VPN address<input required placeholder="Mac@192.168.1.5:port" value={address} onChange={e => setAddress(e.target.value)} /></label>
      <button disabled={!!pairing}>Pair directly</button>
    </form>
    <label><input type="checkbox" disabled={!view.relayAvailable} checked={view.relay} onChange={e => send({ kind: 'relay', enabled: e.target.checked })} /> Allow encrypted relay fallback</label>
    {view.relayAvailable ? <p>Pair directly first. Both machines must consent with the same invited account. Compare this key with Login before approving: <code style={{ overflowWrap: 'anywhere' }}>{view.relayThumbprint}</code></p> : 'Relay unavailable. Connect directly over your LAN or private VPN.'}
    {view.relay && view.relayPeers.map(peer => <button key={peer.id} disabled={!!pairing} onClick={() => send({ kind: 'pairRelay', peer: peer.id })}>Use fallback: {peer.label}</button>)}
    {pairing && <form key={JSON.stringify(pairing)} onSubmit={e => {
      e.preventDefault();
      if (pairing.confirmed || (pairing.role === 'host' && expires <= Date.now())) return;
      void send({ kind: 'confirm', pairing: pairing.id, fingerprint: pairing.fingerprint });
    }}>
      <strong>Confirm this {pairing.role}</strong>
      Compare the entire fingerprint over a separate trusted channel. Confirm separately on both machines.
      <code dir="ltr">{pairing.fingerprint}</code>
      {pairing.confirmed ? <span role="status">Waiting for the other machine</span> : <>
        <label><input type="checkbox" required /> Fingerprints match</label><button>Confirm on this machine</button>
      </>}
      <button type="button" onClick={() => send({ kind: 'reject', pairing: pairing.id, fingerprint: pairing.fingerprint })}>Reject pairing</button>
    </form>}
    {view.peers.map(peer => <section key={peer.id}>
      <h3>{peer.label}</h3>
      {peer.links.map(link => <div key={link.grant}>{link.project}{link.localCheckout && ` → ${link.localCheckout}`} <button onClick={() => send({ kind: 'revoke', grant: link.grant })}>Revoke access</button></div>)}
      <button onClick={() => send({ kind: 'link', peer: peer.id })}>Link checkout</button>
      <button onClick={() => send({ kind: 'unpair', peer: peer.id })}>Unpair</button>
    </section>)}
  </>;
}

function Job({ job, view, send }: Panel & { job: ComputeJob }) {
  const [prompt, edit] = React.useState('');
  const unsent = job.delivery === 'unsent';
  const destinations = view.machines.filter(m => m.id !== view.local && m.id !== job.machine && !m.unavailable);
  return <article>
    <span className="compute-machine">{job.label}</span> <strong>{job.title}</strong>
    <p role="status">{unsent ? 'Queued · not sent' : !job.connected ? 'Disconnected · last known' : job.delivery === 'attempted' ? 'Awaiting receipt' : 'Connected'} · {job.state} · {job.lastUpdate ? new Date(job.lastUpdate).toLocaleString() : 'No update yet'}</p>
    {unsent ? <>
      <button onClick={() => send({ kind: 'cancel', job: job.id })}>Cancel queued job</button>
      <label>Move queued job<select value="" onChange={e => send({ kind: 'retarget', machine: e.target.value, job: job.id })}>
        <option disabled value="">Choose another machine</option>{options(destinations)}
      </select></label>
    </> : !job.connected && job.controls.includes('resume') && <button onClick={() => send({ kind: 'resume', job: job.id })}>Reconnect</button>}
    <div role="log" aria-label="Job history">
      {job.history.map((entry, i) => <section key={i}>
        <small>{entry.kind}</small>
        {entry.kind === 'pr' && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\/?$/.test(entry.url) ?
          <a href={entry.url} target="_blank" rel="noreferrer">{entry.text}</a> : entry.kind === 'diff' ? <pre>{entry.text}</pre> : <div>{entry.text}</div>}
        {entry.kind === 'approval' && (entry.result ?? (job.connected && job.controls.includes('answer') ?
          [true, false].map(allow => <button key={String(allow)} onClick={() => send({ kind: 'answer', job: job.id, approval: entry.approval, allow })}>{allow ? 'Approve' : 'Deny'}</button>) : 'Pending'))}
      </section>)}
    </div>
    {job.connected && job.controls.includes('followUp') && <form onSubmit={async e => {
      e.preventDefault();
      if (prompt.trim() && await send({ kind: 'followUp', job: job.id, prompt })) edit('');
    }}><label>Follow-up<input value={prompt} onChange={e => edit(e.target.value)} required /></label><button>Send follow-up</button></form>}
    {job.connected && job.controls.includes('stop') && <button onClick={() => send({ kind: 'stop', job: job.id })}>Stop job</button>}
  </article>;
}
