import { useState } from 'react';
import type { HarnessId } from '@shared/harness-types';
import type { RoutinesBridge, RoutineOutcome, RoutineSummary } from '@shared/routines';
import { toastError } from '../store';
import { NO_ROUTINES, useRoutines } from '../store/routines';
import { askConfirm, Badge, Button, Icon } from './ui';

// Keep in sync with main's vocsScheduleBaseDef harness list.
const routineToolHarnesses = new Set<HarnessId>(['pi', 'claude', 'codex', 'codex-exec', 'acp', 'native']);

const schedule = { every: 'every', at: 'daily' };
const outcome: Record<RoutineOutcome['result'], string> = {
  sent: 'Sent', queued: 'Queued', 'skipped-pending': 'Skipped (fire already queued)',
  'skipped-blocked': 'Skipped (session blocked)', 'skipped-unsupported': 'Skipped (not supported)'
};

export function RoutinesTab({ sessionId, harness, bridge }: { sessionId: string; harness: HarnessId; bridge: RoutinesBridge }) {
  const routines = useRoutines((s) => s.bySession.get(sessionId) ?? NO_ROUTINES);
  const status = useRoutines((s) => s.status);
  if (status === 'loading') return <div className="pad muted">Loading Routines…</div>;
  if (status === 'error') return <div className="pad" role="alert">Could not load Routines.</div>;
  if (!routines.length) return (
    <div className="panel-empty routines-empty pad">
      <Icon name="clock" />
      <strong>No Routines yet</strong>
      <span>{routineToolHarnesses.has(harness)
        ? 'Ask the agent to create a Routine with its routine tools. Each fire spends a real turn.'
        : 'This harness can’t create Routines.'}</span>
    </div>
  );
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
