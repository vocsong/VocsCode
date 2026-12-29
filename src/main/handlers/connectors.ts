import { connectors, definition, recipeFor } from '../../shared/connectors';
import { PUSH_CHANNELS } from '../../shared/ipc';
import { mcpIdKey } from '../../shared/mcp-ids';
import { activeConnectors, connectorAccess, reconcileConnectors } from '../mcp/connector-access';
import { inspectServer } from '../mcp/client';
import { createNativeMcpOAuth } from '../mcp/oauth';
import type { HandlerContext } from './context';

export function registerConnectors({ deps: { settings, desktop, push }, handle, onShutdown }: HandlerContext) {
  const pending = new Map<string, AbortController>();
  let stop: (() => void) | undefined;
  onShutdown(() => {
    stop?.();
    for (const operation of pending.values()) operation.abort();
    reconcileConnectors([]);
  });
  handle('connectors:active', () => {
    reconcileConnectors(settings.get().mcpServers ?? []);
    return [...activeConnectors.keys()];
  });
  handle('connectors:connect', async ({ id, reconnect }) => {
    const c = connectors.find(item => item.id === id);
    if (!c || pending.has(id)) return { ok: false, error: 'Unknown connector or setup already in progress.' };
    const before = settings.get().mcpServers ?? [];
    const existing = before.find(d => mcpIdKey(d.id) === mcpIdKey(id));
    if (reconnect ? !existing || recipeFor(existing) !== c || existing.disabled : existing) {
      return { ok: false, error: 'Check Connected for a disabled or conflicting server before trying again.' };
    }
    // No account resources to observe until a desktop user opts into sign-in.
    if (c.scope) stop ??= settings.onChange(s => reconcileConnectors(s.mcpServers ?? []));
    const controller = new AbortController();
    pending.set(id, controller);
    const oauth = c.scope ? createNativeMcpOAuth({ resource: c.url, issuer: new URL(c.url).origin, scopes: [c.scope],
      openExternal: url => desktop.openExternal(url) }) : undefined;
    let access: Awaited<ReturnType<typeof connectorAccess>> | undefined;
    let committed = false;
    try {
      if (oauth) {
        await oauth.authorize(controller.signal);
        access = await connectorAccess(c, oauth);
      }
      const result = await inspectServer(access?.def ?? definition(c), {});
      if (!result.ok || !result.tools.length) return { ok: false, error: 'No tools found. Check network access and account permissions, then retry.' };
      controller.signal.throwIfAborted();
      if (JSON.stringify(before) !== JSON.stringify(settings.get().mcpServers ?? [])) return { ok: false, error: 'Settings changed. Refresh and retry.' };
      if (!existing) push(PUSH_CHANNELS.settingsChanged, await settings.update({ mcpServers: [...before, definition(c)] }, before));
      controller.signal.throwIfAborted();
      if (access) {
        activeConnectors.get(id)?.close();
        activeConnectors.set(id, access);
      }
      committed = true;
      return { ok: true, tools: result.tools.length };
    } catch {
      return { ok: false, error: 'Setup did not finish. Check browser consent, account policy and network access, then retry.' };
    } finally {
      pending.delete(id);
      if (!committed) { access?.close(); oauth?.clear(); }
    }
  });
}
