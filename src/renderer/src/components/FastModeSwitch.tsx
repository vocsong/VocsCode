import { useId, useState } from 'react';
import type { SessionMeta } from '../../../shared/types';
import { FAST_MODE_COST_WARNING, fastModeSupport } from '../../../shared/fast-mode';
import { canInvoke } from '../api';
import { setSessionFastMode } from '../sessionActions';
import { useStore } from '../store';
import { askConfirm, Icon, Spinner } from './ui';

const STATUS_LABELS = { off: 'Inactive', requested: 'Requested', on: 'Active', unavailable: 'Unavailable', cooldown: 'Cooldown' };

/** One switch selects the request; the line under it reports what the runtime actually did. */
export function FastModeSwitch({ session }: { session: SessionMeta }) {
  const reasonId = useId();
  const providers = useStore((s) => s.settings?.providers);
  const toast = useStore((s) => s.toast);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const support = fastModeSupport(session.config.harness, session.activeModel ?? session.config.model, providers);
  const busy = session.status === 'running' || session.status === 'starting' || session.status === 'awaiting';
  const requested = !!session.config.fastMode;
  const status = session.fastModeStatus;
  const blocked = !canInvoke('sessions:setFastMode') ? 'Fast mode cannot be changed from this connection.' : busy ? 'Stop the session before changing Fast mode.' : undefined;
  const unavailable = !support.supported ? support.reason ?? 'Fast mode is not supported on this route.' : undefined;
  const reason = blocked ?? unavailable;

  const change = async (enabled: boolean, anchor?: HTMLButtonElement) => {
    if (pending || blocked || enabled === requested || (enabled && unavailable)) return;
    setPending(true);
    setError(undefined);
    try {
      if (enabled && !await askConfirm({
        title: 'Enable Fast mode?',
        body: FAST_MODE_COST_WARNING,
        confirmLabel: 'Enable Fast mode',
        anchor,
      })) return;
      await setSessionFastMode(session.id, enabled);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      // Clicking in the confirmation dismisses the menu; a failed write still needs a toast.
      toast(`Fast mode change failed: ${message}`, 'error');
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="mpc-fast" aria-busy={pending}>
      <button
        type="button"
        role="menuitemcheckbox"
        aria-label="Fast mode"
        aria-checked={requested}
        aria-describedby={reason ? reasonId : undefined}
        // The model panel's arrow keys reach it as the last item of the Effort column, whose one tab
        // stop is the checked level.
        data-mpc-item=""
        tabIndex={-1}
        className={`mpc-fast-btn${requested ? ' on' : ''}`}
        // Turning a request off stays possible on a route that no longer supports it.
        disabled={pending || !!blocked || (!requested && !!unavailable)}
        onClick={(e) => void change(!requested, e.currentTarget)}
      >
        {pending ? <Spinner size={12} /> : <Icon name="bolt" size={13} />}
        <span>Fast mode</span>
        <span className="mpc-fast-state">{requested ? 'On' : 'Off'}</span>
      </button>
      {requested && (
        <div className="mpc-note" role="status" title={status?.detail}>{STATUS_LABELS[status?.state ?? 'requested']}</div>
      )}
      {reason && <div className="mpc-note" id={reasonId}>{reason}</div>}
      {error && <div role="alert" className="mpc-note">Fast mode change failed: {error}</div>}
    </div>
  );
}
