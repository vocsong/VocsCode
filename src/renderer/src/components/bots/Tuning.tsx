/** Fewer repeated checks: the two switches in the settings, and what became of each check of a commit. */
import { useState } from 'react';
import type { CheckUse, Tuning } from '@shared/verification';
import { invoke } from '../../api';
import { relTime } from '../../format';
import { toastError, useStore } from '../../store';
import { canUseBots, useBots } from '../../store/bots';
import { SettingsGroup } from '../SettingsPrimitives';
import { Toggle } from '../ui';

/** Settings → General. */
export function TuningGroup() {
  const tuning = useBots((s) => s.tuning);
  const [busy, setBusy] = useState(false);
  if (!canUseBots()) return null;
  const set = async (change: Partial<Tuning>) => {
    setBusy(true);
    try { useStore.getState().toast((await invoke('bots:tuning', change)).message, 'success'); } catch (error) { toastError(error); } finally { setBusy(false); }
  };
  return (
    <SettingsGroup id="general-checks" title="Checks and reviews" description="Repeat less, and leave room for your own work." icon="check">
      <Toggle checked={!!tuning?.reuse} disabled={busy} onChange={(reuse) => void set({ reuse })} label="Show which earlier check results still hold" />
      <p className="field-hint">A result holds only if the files, the check, its tools and the system are exactly the same, and for a day at most. Anything unknown means it has to run again. A merge still needs a run of its own commit.</p>
      <Toggle checked={!!tuning?.limits} disabled={busy} onChange={(limits) => void set({ limits })} label="Hold back automatic reviews while this computer is busy" />
      <p className="field-hint">Reviews you start go first and are never held back. The others wait while a processor, 2 GB of memory or 5 GB of disk space isn’t free. These limits are cautious guesses, not measured ones.</p>
    </SettingsGroup>
  );
}

const USES: Record<CheckUse['use'], string> = { again: 'Has to run', reused: 'Reused', ran: 'Ran', 'left-out': 'Left out' };

export function CheckUses({ uses }: { uses: readonly CheckUse[] }) {
  const count = (use: CheckUse['use']) => uses.filter((entry) => entry.use === use).length;
  const kinds = (Object.keys(USES) as CheckUse['use'][]).filter((use) => count(use));
  return (
    <details data-testid="check-uses">
      <summary>Which checks have to run: {kinds.map((use) => `${count(use)} ${use === 'again' ? 'to run' : USES[use].toLowerCase()}`).join(', ')}</summary>
      <ul>{kinds.flatMap((use) => uses.filter((entry) => entry.use === use)).map(({ check, use, why, from }) => (
        <li key={check} data-use={use}>
          <div><b className="mono">{check}</b><span className="verify-state">{USES[use]}{from && ` from commit ${from.head.slice(0, 8)}, run ${relTime(from.at)}`}</span></div>
          <div>{why}</div>
        </li>
      ))}</ul>
      <div className="verify-foot">A reused result doesn’t count for the merge. Nobody records which packages were really installed, only the lockfile, so run a check again if you changed node_modules by hand.</div>
    </details>
  );
}
