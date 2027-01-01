/** Stop all automation: the switch in the settings, and the reminder over the bots for as long as it is on. */
import { useState } from 'react';
import { invoke } from '../../api';
import { toastError, useStore } from '../../store';
import { canUseBots, useBots } from '../../store/bots';
import { SettingsGroup } from '../SettingsPrimitives';
import { Button, Icon } from '../ui';
import './bots.css';

function useSwitch(): { busy: boolean; set: (stopped: boolean) => void } {
  const [busy, setBusy] = useState(false);
  const set = async (stopped: boolean) => {
    setBusy(true);
    try { useStore.getState().toast((await invoke('bots:automation', { stopped })).message, 'success'); } catch (error) { toastError(error); } finally { setBusy(false); }
  };
  return { busy, set: (stopped) => void set(stopped) };
}

/** Settings → General. A stop needs no dialog: it takes nothing away that can't go on. */
export function AutomationGroup() {
  const stop = useBots((s) => s.automation);
  const { busy, set } = useSwitch();
  if (!canUseBots()) return null;
  return (
    <SettingsGroup id="general-automation" title="Stop all automation" description="One switch over everything Vocs Code starts by itself, in all projects and sessions." icon="stop">
      <div className="automation-stop" data-testid="automation" data-stopped={!!stop}>
        <p role="status"><b>{stop ? 'All automation is stopped.' : 'Automation goes on, as you have set it up.'}</b>{stop?.problem && ` ${stop.problem}`}</p>
        <p>{stop ? 'Stopped' : 'What it stops'}, also after a restart, until you allow it again here:</p>
        <ul>
          <li>Reviews, repairs and rechecks. Those under way end, and don’t come back when you allow automation again.</li>
          <li>Bots starting or messaging jobs, answering news and checking in by themselves. What waits stays, and goes on later.</li>
          <li>Merges by themselves. You are asked instead.</li>
          <li>Updates of your local branches after a merge.</li>
          <li>Routines in all sessions. What comes due meanwhile is skipped.</li>
        </ul>
        <p>What it doesn’t do: a job or session that is in the middle of a turn finishes it, and so does a goal. Nothing that was done is undone. Your settings and switches stay as they are. What you ask for yourself still happens.</p>
        {stop
          ? <Button variant="primary" size="sm" disabled={busy} onClick={() => set(false)}>Allow automation again</Button>
          : <Button variant="danger" size="sm" disabled={busy} onClick={() => set(true)}>Stop all automation</Button>}
      </div>
    </SettingsGroup>
  );
}

export function AutomationNotice() {
  const stop = useBots((s) => s.automation);
  const { busy, set } = useSwitch();
  if (!stop) return null;
  return (
    <div className="automation-notice" role="status" data-testid="automation-notice">
      <Icon name="pause" size={12} />
      <span>{stop.problem ?? 'You stopped all automation. Bots only do what you ask them.'}</span>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => set(false)}>Allow again</Button>
    </div>
  );
}
