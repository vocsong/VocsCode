/**
 * Vesta's place in the title bar: opens the panel, closes it again, and shows when Vesta is working.
 *
 * Kept out of `Vesta.tsx` because the title bar always renders it: importing the launcher from the
 * panel module would put the whole floating panel, its transcript rows and its portal back on the
 * first paint, which is exactly what the panel's lazy boundary is meant to avoid.
 */
import { AGENT_NAME } from '../../../shared/agent';
import { invoke } from '../api';
import { toastError, useStore } from '../store';
import { Icon, Spinner } from './ui';

export function VestaLauncher() {
  const enabled = useStore((s) => !!s.settings?.onboardingDone && s.settings.agent?.enabled !== false);
  const collapsed = useStore((s) => s.settings?.agent?.collapsed !== false);
  const busy = useStore((s) => s.agent.busy);
  if (!enabled) return null;
  const toggle = () => {
    const current = useStore.getState().settings?.agent ?? {};
    void invoke('settings:update', { agent: { ...current, collapsed: !collapsed } }).catch(toastError);
  };
  return (
    <button
      type="button"
      className={`titlebar-vesta ${collapsed ? '' : 'open'} ${busy ? 'busy' : ''}`}
      aria-label={collapsed ? `Open ${AGENT_NAME}` : `Minimize ${AGENT_NAME}`}
      aria-pressed={!collapsed}
      title={`${AGENT_NAME} — the in-app assistant`}
      onClick={toggle}
    >
      {busy ? <Spinner size={12} /> : <Icon name="sparkles" size={14} />}
      <span>{AGENT_NAME}</span>
    </button>
  );
}
