import { useCallback, useEffect, useState } from 'react';
import { connectors, type Connector } from '../../../shared/connectors';
import type { McpServerDef, McpStoreInfo } from '../../../shared/types';
import { mcpIdKey } from '../../../shared/mcp-ids';
import { invoke } from '../api';
import { useStore } from '../store';
import { askConfirm, Button, Icon } from './ui';
import './connectors.css';

export { safeDestination } from '../../../shared/connectors';

export function useConnections(done: () => void) {
  const toast = useStore(s => s.toast);
  const [active, setActive] = useState<string[]>([]);
  const [busy, setBusy] = useState('');
  const [remembered, setRemembered] = useState<string[]>([]);
  const refresh = useCallback(async () => {
    try {
      setActive(await invoke('connectors:active', undefined));
      setRemembered(await invoke('connectors:remembered', undefined));
    } catch { setActive([]); setRemembered([]); }
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 30_000);
    return () => clearInterval(timer);
  }, [refresh]);
  const connect = async (c: Connector, reconnect = false, restore = false) => {
    let remember = false;
    if (!await askConfirm({ title: `${restore ? 'Restore' : reconnect ? 'Reconnect' : 'Connect'} ${c.name}?`, confirmLabel: restore ? 'Restore and test' : c.scope ? 'Sign in and test' : 'Test and add', body: <>
      <p>{c.description}</p><p className="mono">{c.url}</p>
      <p>{restore ? `Use the saved ${c.publisher} grant on this computer for scope “${c.scope}”.` : c.scope ? `Requires a ${c.publisher} account and browser consent for scope “${c.scope}”. Review the grant: tools may change your data. Reconnect after restart or expiry.` : 'Public service. No account needed. Usage limits may apply.'}</p>
      {!restore && c.tokenEndpoint && <label><input type="checkbox" onChange={e => { remember = e.currentTarget.checked; }} /> Remember on this computer with OS encryption if supported. Choose Restore after restart. Disabling or removing forgets access.</label>}
      <p>Test for tools, then share with supported sessions and jobs across projects. Tool inputs go to {c.publisher}. Disable per project in the MCP panel.</p>
    </> })) return;
    setBusy(c.id);
    try {
      const result = await invoke('connectors:connect', { id: c.id, reconnect, remember, restore });
      if (!result.ok) return toast(result.error ?? 'Setup failed', 'error');
      await refresh();
      done();
      toast(`${c.name} · ${result.tools} ${result.tools === 1 ? 'tool' : 'tools'} found. ${remember && !result.remembered ? 'Session only: no secure refresh grant available. ' : ''}Start a new session to use them.`, 'success');
    } catch { toast('Setup unavailable. Try again in the desktop app.', 'error'); }
    finally { setBusy(''); }
  };
  return { active, remembered, busy, connect, refresh };
}

const marks: Record<string, [string, string]> = {
  Cloudinary: ['#7db6ff', '☁'], Fireflies: ['#df98f8', '✳'], beehiiv: ['#ffa474', '⬡'],
  Notion: ['#f5f5f5', 'N'], Linear: ['#8286ff', '◩'], DeepWiki: ['#56d5e8', '◈'], Exa: ['#658aff', 'E'],
  'Hugging Face': ['#ffcb52', '🤗'], ClickUp: ['#ed78d3', '❯'], Context7: ['#74de9a', 'C7'], Wix: ['#f9d87c', 'W'],
  Intercom: ['#60b4ff', '▥'], Amplitude: ['#64acff', '∿'], Grep: ['#a2cbff', '⌕'], Neon: ['#55e6b4', 'N'],
  Netlify: ['#4edccc', '✳'], 'Microsoft Learn': ['#7fc7ff', '⊞'], Sentry: ['#c4a1fc', '◬'], Retool: ['#ffad82', 'R'],
  'Cloudflare Docs': ['#ffab61', '☁'], 'AWS Knowledge': ['#ffad48', 'aws'],
  'OpenAI Docs': ['#85dec6', '◎'], Sanity: ['#ff796e', 'S'], Cloudflare: ['#ffab61', '☁']
};

interface Props {
  query: string;
  busy: string;
  servers: McpServerDef[];
  stores: McpStoreInfo[];
  onStore(id: string): void;
  onConnect(c: Connector): void;
  onManage(): void;
}

export function ConnectorLibrary({ query, servers, stores, busy, onStore, onConnect, onManage }: Props) {
  const [category, setCategory] = useState('All');
  const shown = connectors.filter(c => (category === 'All' || c.category === category) && [c.name, c.category, c.publisher, c.description, c.url].join(' ').toLowerCase().includes(query));
  const configured = new Set(servers.map(s => mcpIdKey(s.id)));
  return <div className="connector-library">
    <div className="connector-chips">
      {['All', ...new Set(connectors.map(c => c.category))].map(name => <button key={name} type="button" aria-pressed={category === name} onClick={() => setCategory(name)}>{name}</button>)}
    </div>
    {stores.map(store => {
      const count = store.servers.filter(d => !configured.has(mcpIdKey(d.id)) && d.id.toLowerCase().includes(query)).length;
      return count ? <Button key={store.id} size="sm" icon="download" onClick={() => onStore(store.id)}>Review {count} from {store.label}</Button> : null;
    })}
    <div className="connector-count muted small" role="status">{shown.length ? `${shown.length} connectors · Shared across projects after setup` : 'No matches. Try another category or search term.'}</div>
    <div className="connector-grid">
      {shown.map(c => {
        const saved = configured.has(mcpIdKey(c.id));
        const [color, glyph] = marks[c.name] ?? ['var(--accent)', c.name[0]];
        return <article className="connector-tile" key={c.id}>
          <div className="connector-heading"><span className="connector-mark" aria-hidden style={{ color }}>{glyph}</span>
            <div><strong>{c.name}</strong><div className="small muted" title={c.source}>{c.publisher}</div></div>
          </div>
          <p>{c.description}</p>
          <div className="connector-footer"><span className="muted small"><Icon size={13} name={c.scope ? 'external' : 'check'} /> {c.scope ? 'Sign in' : 'No account'}</span>
            <Button size="sm" disabled={!!busy} title={`${saved ? 'Manage' : 'Connect'} ${c.name}`} onClick={() => saved ? onManage() : onConnect(c)}>{busy === c.id ? 'Testing…' : saved ? 'Manage' : 'Connect'}</Button>
          </div>
        </article>;
      })}
    </div>
  </div>;
}
