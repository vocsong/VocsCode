import { useState } from 'react';
import type { RoutinesBridge, RoutineOutcome, RoutineSummary } from '@shared/routines';
import { toastError } from '../store';
import { askConfirm, Badge, Button } from './ui';

const schedule = { every: 'every', at: 'daily' };
const outcome: Record<RoutineOutcome['result'], string> = {
  sent: 'Sent', queued: 'Queued', 'skipped-pending': 'Skipped (fire already queued)',
  'skipped-blocked': 'Skipped (session blocked)', 'skipped-unsupported': 'Skipped (not supported)'
};

export function RoutinesTab({ routines, bridge }: { routines: readonly RoutineSummary[]; bridge: RoutinesBridge }) {
  return (
    <ul className="routines-list pad" aria-label="Session Routines">
      {routines.map((routine) => <RoutineRow key={routine.id} routine={routine} bridge={bridge} />)}
    </ul>
  );
}

function RoutineRow({ routine, bridge }: { routine: RoutineSummary; bridge: RoutinesBridge }) {
  const [busy, setBusy] = useState(false);
  const { id, sessionId, name, paused, lastOutcome } = routine;
  const timing = routine.kind === 'in' ? 'Once' : `${schedule[routine.kind]} ${routine.spec}`;
  const next = new Date(routine.nextRunAt);
  const act = async (action: 'pause' | 'resume' | 'remove', anchor: HTMLButtonElement) => {
    if (action === 'remove' && !await askConfirm({
      title: 'Remove Routine?', body: `“${name}” will no longer fire.`, confirmLabel: 'Remove Routine', danger: true, anchor
    })) return;
    setBusy(true);
    try {
      await bridge[action](sessionId, id);
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="routine-row">
      <div><strong>{name}</strong> {paused && <Badge>Paused</Badge>}</div>
      <div className="muted small">{timing} · Runs: {routine.runs}</div>
      <div className="muted small">Next fire: {paused ? '—' : <time dateTime={next.toISOString()}>{next.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>}</div>
      {lastOutcome && <div className="muted small">Last outcome: {outcome[lastOutcome.result]}{lastOutcome.detail && ` · ${lastOutcome.detail}`}</div>}
      <div className="routine-actions">
        <Button size="sm" disabled={busy} onClick={(e) => void act(paused ? 'resume' : 'pause', e.currentTarget)}>{paused ? 'Resume' : 'Pause'}</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={(e) => void act('remove', e.currentTarget)}>Remove</Button>
      </div>
    </li>
  );
}
