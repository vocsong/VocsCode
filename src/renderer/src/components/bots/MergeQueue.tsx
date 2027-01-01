/** Merges in order: the switch in the settings, and what a job's card says of its turn. */
import { useState } from 'react';
import type { BotJob } from '@shared/bots';
import { invoke } from '../../api';
import { toastError, useStore } from '../../store';
import { canUseBots, useBots } from '../../store/bots';
import { SettingsGroup } from '../SettingsPrimitives';
import { Toggle } from '../ui';

/** Settings → General. */
export function MergeQueueGroup() {
  const queue = useBots((s) => s.mergeQueue);
  const [busy, setBusy] = useState(false);
  if (!canUseBots()) return null;
  const set = async (on: boolean) => {
    setBusy(true);
    try { useStore.getState().toast((await invoke('bots:mergeQueue', { on })).message, 'success'); } catch (error) { toastError(error); } finally { setBusy(false); }
  };
  return (
    <SettingsGroup id="general-merges" title="Merges in order" description="When several jobs are ready for the same branch, merge them one after the other." icon="pr">
      <Toggle checked={!!queue?.on} disabled={busy} onChange={(on) => void set(on)} label="Merge bot jobs into the same branch in the order they asked" />
      <p className="field-hint">This only sets the order. Who has to say yes stays as it is, and a job that waits for you holds up no other. Your own merges on GitHub are respected. If GitHub’s answer to a merge is lost, the app finds out what happened before it sends anything else to that branch.</p>
      {queue?.problem && <p role="alert">{queue.problem}</p>}
    </SettingsGroup>
  );
}

const nth = (n: number): string => `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`;

export function MergeTurn({ job }: { job: BotJob }) {
  const own = useBots((s) => s.mergeQueue?.waiting.find(({ jobId }) => jobId === job.id));
  if (!own || job.ended) return null;
  return <div className="bot-card-detail" data-testid="merge-turn">{own.place ? `${nth(own.place)} in line to merge into ${own.target}` : 'Lets others merge first'}{own.why && ` · ${own.why}`}</div>;
}
