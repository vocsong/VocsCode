/**
 * MCP page: the global server list this app injects, plus a read-only look at each harness's own
 * store so a definition can be copied across. Per-repo servers live on the right-panel MCP tab.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { McpServerDef, McpStoreInfo } from '../../../shared/types';
import { MCP_BUILTIN_IDS } from '../../../shared/types';
import { mcpIdIssues } from '../../../shared/mcp-ids';
import { invoke } from '../api';
import { useStore } from '../store';
import { McpServerForm, emptyServer } from './McpServerForm';
import { ConnectorLibrary, safeDestination, useConnections } from './ConnectorLibrary';
import { recipeFor } from '../../../shared/connectors';
import { CuaCard } from './CuaCard';
import { askConfirm, Badge, Button, EmptyState, Icon, Spinner, Toggle } from './ui';

const OWN_TAB = 'vocs-code';

export function McpView() {
  const setView = useStore((s) => s.setView);
  const toast = useStore((s) => s.toast);
  const openVesta = useStore((s) => s.openVesta);
  const settings = useStore((s) => s.settings);
  const [stores, setStores] = useState<McpStoreInfo[] | null>(null);
  const [tab, setTab] = useState<string>(OWN_TAB);
  const [page, setPage] = useState('Browse');
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<McpServerDef | null>(null);

  const navigate = (next: string, store = OWN_TAB) => {
    setQuery(''); setPage(next); setTab(store); setEditing(null);
  };
  const { active, remembered, busy, connect, refresh } = useConnections(() => navigate('Connected'));
  const servers = useMemo(() => settings?.mcpServers ?? [], [settings]);
  // The built-in is not a user entry; a same-named leftover in the store is inert and hidden here.
  const userServers = useMemo(() => servers.filter((d) => !MCP_BUILTIN_IDS.includes(d.id)), [servers]);
  // A server saved under a name that folds onto a built-in's, or onto another server's, is never
  // loaded; it stays listed with the reason so it can be renamed or removed.
  const notLoaded = useMemo(() => new Map(mcpIdIssues(userServers).map((issue) => [issue.id, issue.reason])), [userServers]);
  const builtinOff = (id: string) => (settings?.mcpDisabledBuiltins ?? []).includes(id);
  const setBuiltinGlobally = (id: string, on: boolean) => {
    const cur = settings?.mcpDisabledBuiltins ?? [];
    return invoke('settings:update', { mcpDisabledBuiltins: on ? cur.filter((x) => x !== id) : [...new Set([...cur, id])] });
  };

  const load = useCallback(async () => {
    try {
      setStores(await invoke('mcp:stores', undefined));
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
      setStores([]);
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (list: McpServerDef[]): Promise<boolean> => {
    try {
      await invoke('settings:update', { mcpServers: list });
      await refresh();
      return true;
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
      return false;
    }
  };

  const upsert = async (def: McpServerDef) => {
    const exists = userServers.some((s) => s.id === def.id);
    if (!(await save(exists ? userServers.map((s) => (s.id === def.id ? { ...s, ...def } : s)) : [...userServers, def]))) return;
    setEditing(null);
    toast(exists ? 'Server updated' : 'Server added', 'success');
  };

  const remove = async (def: McpServerDef) => {
    const ok = await askConfirm({ title: `Remove "${def.id}"?`, body: <>Remove the shared definition from Vocs Code. Restart existing sessions to drop loaded tools. Provider settings and external account grants are unchanged.</>, confirmLabel: 'Remove', danger: true });
    if (!ok) return;
    if (!(await save(userServers.filter((s) => s.id !== def.id)))) return;
    if (editing?.id === def.id) setEditing(null);
  };

  const importFrom = async (defs: McpServerDef[]) => {
    const [def] = defs;
    if (!def || defs.length !== 1) return;
    if (!await askConfirm({ title: 'Share with Vocs Code?', body: <>Add {def.id} ({safeDestination(def)}) to supported projects and jobs. The original stays independent. Share only servers you trust.</>, confirmLabel: 'Share' })) return;
    const r = await invoke('mcp:import', { servers: defs, to: 'global' });
    if (!r.ok) return toast(r.error ?? 'Import failed', 'error');
    toast(`Copied ${def.id}`, 'success');
    navigate('Connected');
  };

  const q = query.trim().toLowerCase();
  const match = (d: McpServerDef) => !q || d.id.toLowerCase().includes(q) || (d.description ?? '').toLowerCase().includes(q) || (safeDestination(d) ?? '').toLowerCase().includes(q);
  const activeStore = stores?.find((s) => s.id === tab);
  const shown = tab === OWN_TAB ? userServers.filter(match) : (activeStore?.servers ?? []).filter(match);

  return (
    <div className="skills mcp-page">
      <div className="skills-top">
        <div className="skills-title">
          <Button variant="ghost" size="sm" icon="chevronRight" className="rot180" onClick={() => setView('chat')} title="Back" />
          Connectors
        </div>
        <div className="skills-actions">
          <div className="skills-search">
            <Icon name="search" size={14} />
            <input aria-label="Search connectors" placeholder="Search connectors" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <Button size="sm" icon="refresh" onClick={() => { void load(); void refresh(); }} title="Re-read the harness stores">
            Refresh
          </Button>
          {page === 'Advanced' && <><Button size="sm" icon="sparkles" onClick={() => openVesta('Set up this MCP server for me: ')} title="Describe or paste a server and let Vox Bot configure it">
            Set up with Vox Bot
          </Button>
          <Button variant="primary" size="sm" icon="plus" onClick={() => { navigate('Advanced'); setEditing(emptyServer()); }}>
            Add server
          </Button></>}
        </div>
      </div>

      <div className="connector-nav">
        {['Browse', 'Connected', 'Advanced'].map(p => <button type="button" key={p} aria-pressed={page === p} onClick={() => navigate(p)}>{p} {p === 'Connected' ? userServers.length : ''}</button>)}
      </div>
      {page === 'Advanced' && <div className="skills-tabs">
        <button type="button" className={`atab ${tab === OWN_TAB ? 'active' : ''}`} onClick={() => setTab(OWN_TAB)}>
          Vocs Code
          <span className="atab-count">{userServers.length}</span>
        </button>
        {(stores ?? []).map((s) => (
          <button key={s.id} type="button" className={`atab ${tab === s.id ? 'active' : ''}`} title={s.path} onClick={() => setTab(s.id)}>
            {s.label}
            <span className="atab-count">{s.servers.length}</span>
          </button>
        ))}
      </div>}

      <div className="mcp-body" key={page + tab}>
        {page === 'Browse' ? <ConnectorLibrary query={q} servers={userServers} busy={busy} stores={stores ?? []} onStore={s => navigate('Advanced', s)} onConnect={c => void connect(c)} onManage={() => navigate('Connected')} /> : tab === OWN_TAB ? (
          <>
            <p className="mcp-intro muted small">
              Start a new session after changes. Use the MCP panel for project overrides. Cursor requires Full Auto; ACP depends on agent support. Conversation-only bots keep their own tools.
            </p>
            <details className="connector-builtins" open={page === 'Advanced'}>
              <summary>Built-in tools · GitNexus and Cua Driver</summary>
            <div className="mcp-card">
              <div className="mcp-row-head">
                <Toggle ariaLabel="GitNexus" checked={!builtinOff('gitnexus')} onChange={(v) => void setBuiltinGlobally('gitnexus', v)} />
                <Icon name="server" size={12} />
                <span className="mcp-name">GitNexus</span>
                <Badge tone="blue">built-in</Badge>
              </div>
              <div className="muted small">
                Ships with Vocs Code — one shared process serves every indexed repo, and each session
                sees only its own graph (plus any repo you share). Turn it off for a single repo on
                that repo's MCP panel tab.
              </div>
            </div>
            <CuaCard />
            </details>
            {userServers.length === 0 && !editing && (
              <EmptyState icon="server" title="No MCP servers yet">
                <p>Browse the library or add a custom MCP server. Start a new session to use it.</p>
                <Button variant="primary" icon="plus" onClick={() => setEditing(emptyServer())}>
                  Add your first server
                </Button>
              </EmptyState>
            )}
            {shown.map((def) =>
              editing && editing.id === def.id ? (
                <div key={def.id} className="mcp-card editing">
                  <McpServerForm value={editing} takenIds={[...userServers.map((s) => s.id), ...MCP_BUILTIN_IDS]} onSave={(d) => void upsert(d)} onCancel={() => setEditing(null)} />
                </div>
              ) : (
                <div key={def.id} className="mcp-card">
                  <div className="mcp-row-head">
                    <Toggle ariaLabel={def.id} checked={!def.disabled} onChange={(v) => void save(userServers.map((s) => (s.id === def.id ? { ...s, disabled: v ? undefined : true } : s)))} />
                    <span className="mcp-name">{recipeFor(def)?.name ?? def.id}</span>
                    {recipeFor(def)?.scope && !def.disabled && <Badge tone={active.includes(def.id) ? 'blue' : 'amber'}>{active.includes(def.id) ? remembered.includes(def.id) ? 'Remembered' : 'Session only' : remembered.includes(def.id) ? 'Restore access' : 'Reconnect required'}</Badge>}
                    <Badge tone={def.transport === 'stdio' ? 'neutral' : 'blue'}>{def.transport}</Badge>
                    {def.harnesses?.map((h) => (
                      <Badge key={h} tone="purple">
                        {h}
                      </Badge>
                    ))}
                    {notLoaded.has(def.id) && <Badge tone="amber">not loaded</Badge>}
                    <span className="spacer" />
                    {recipeFor(def)?.scope && !def.disabled && !active.includes(def.id) && remembered.includes(def.id) && <Button size="sm" variant="primary" disabled={!!busy} onClick={() => { const c = recipeFor(def); if (c) void connect(c, true, true); }}>Restore</Button>}
                    {recipeFor(def)?.scope && <Button size="sm" disabled={!!busy || def.disabled} onClick={() => { const c = recipeFor(def); if (c) void connect(c, true); }}>Reconnect</Button>}
                    <Button size="sm" variant="ghost" icon="edit" title="Edit" onClick={() => setEditing({ ...def })}>Edit & test</Button>
                    <Button size="sm" variant="ghost" icon="trash" title="Remove" onClick={() => void remove(def)} />
                  </div>
                  <code className="mcp-cmd mono">{safeDestination(def) ?? 'Custom configuration'}</code>
                  {def.description && <div className="mcp-desc muted small">{def.description}</div>}
                  {notLoaded.has(def.id) && <div className="mcp-error small" data-testid="mcp-not-loaded">{notLoaded.get(def.id)}</div>}
                </div>
              )
            )}
            {editing && !userServers.some((s) => s.id === editing.id) && (
              <div className="mcp-card editing">
                <McpServerForm value={editing} takenIds={[...userServers.map((s) => s.id), ...MCP_BUILTIN_IDS]} onSave={(d) => void upsert(d)} onCancel={() => setEditing(null)} />
              </div>
            )}
            {q && shown.length === 0 && userServers.length > 0 && <div className="skill-none">No servers match “{query}”.</div>}
          </>
        ) : (
          <HarnessStore store={activeStore} loading={stores === null} shown={shown} onImport={importFrom} />
        )}
      </div>
    </div>
  );
}

function HarnessStore({ store, loading, shown, onImport }: { store: McpStoreInfo | undefined; loading: boolean; shown: McpServerDef[]; onImport: (defs: McpServerDef[]) => void }) {
  if (loading) {
    return (
      <div className="skills-loading">
        <Spinner size={14} /> Reading harness stores…
      </div>
    );
  }
  if (!store) return <div className="skill-none">Unknown store.</div>;
  return (
    <>
      <div className="mcp-store-head">
        <span className="skill-root-path mono" title={store.path}>
          {store.display}
        </span>
        {!store.exists && <Badge tone="neutral">not present</Badge>}
        <span className="spacer" />
        <Badge tone="neutral">Read only</Badge>
      </div>
      <p className="mcp-intro muted small">Read-only. {store.label} loads these itself; copy one here to have this app offer it to the other harnesses too.</p>
      {store.error && <div className="skills-error">{store.error}</div>}
      {store.exists && store.servers.length === 0 && !store.error && <div className="skill-none">No MCP servers configured.</div>}
      {shown.map((def) => (
        <div key={def.id} className="mcp-card">
          <div className="mcp-row-head">
            <span className="mcp-name">{def.id}</span>
            <Badge tone={def.transport === 'stdio' ? 'neutral' : 'blue'}>{def.transport}</Badge>
            {def.disabled && <Badge tone="amber">disabled</Badge>}
            <span className="spacer" />
            {safeDestination(def) && !def.disabled ? <Button size="sm" icon="download" onClick={() => onImport([def])}>Share</Button> : <Badge tone="amber">Use manual setup</Badge>}
          </div>
          <code className="mcp-cmd mono">{safeDestination(def) ?? 'Custom arguments or credentials are not copied. Review and add manually.'}</code>
        </div>
      ))}
    </>
  );
}
