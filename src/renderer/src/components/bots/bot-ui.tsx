import type { BotBlockReason, BotHost, BotJobState, BotRunBinding, BotSelection } from '../../../../shared/bots';
import { useStore, toastError } from '../../store';
import { useBotsPreview } from '../../bots-preview';
import { Button, Field } from '../ui';

export type BotTask = <T>(operation: () => Promise<T>, refresh?: boolean) => Promise<T | undefined>;
export const scriptedLabel = 'Scripted test output';

const reasonText: Record<BotBlockReason, string> = {
  archived: 'This bot is archived and cannot accept new work.',
  brief_required: 'Enter a job brief.',
  project_required: 'Select a project for this job.',
  selection_required: 'Set a harness and model in the bot’s Settings.',
  host_unavailable: 'The selected host is unavailable. No other host was selected.',
  runner_unqualified: 'No qualified runner is available for this selection.'
};

export const jobStates: Record<BotJobState, [string, string]> = {
  queued: ['Queued', 'Waiting to start.'],
  starting: ['Starting', 'Starting is not confirmation that work is running.'],
  running: ['Running', 'Work is reported in progress.'],
  awaiting_owner: ['Awaiting owner', 'Waiting for owner input or approval.'],
  completed: ['Completed', 'Work ended; completion does not verify the result.'],
  blocked: ['Blocked', 'Work could not proceed. A receipt does not mean it ran.'],
  failed: ['Failed', 'Work ended with an error.'],
  cancelled: ['Cancelled', 'The job was cancelled.'],
  interrupted: ['Interrupted', 'Work did not finish normally. Inspect its state before retrying.']
};

export function Blocked({ reasons }: { reasons: BotBlockReason[] }) {
  return <div role="status" className="bots-card"><strong>Blocked</strong><ul>{reasons.map((reason) => <li key={reason}>{reasonText[reason]}</li>)}</ul></div>;
}

type HostSource = BotSelection['hostSource'];
const hostSources: Record<HostSource, string> = { job: 'Job override', bot: 'Bot override', owner: 'Owner default' };

export function hostLabel(hosts: BotHost[], id: string, source?: HostSource) {
  const name = hosts.some((host) => host.id === id && host.kind === 'local') ? 'This computer' : 'Unavailable host';
  return source ? `${name} · ${hostSources[source]}` : name;
}

export function HostField({ label, value, hosts, inheritedId, inheritedSource, overrideSource, onChange }: {
  label: string; value: string | null; hosts: BotHost[]; inheritedId: string; inheritedSource: HostSource;
  overrideSource: 'bot' | 'job'; onChange: (value: string | null) => void;
}) {
  return <Field label={label}><select title={value ?? inheritedId} value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
    <option value="">{hostLabel(hosts, inheritedId, inheritedSource)}</option>
    {value && !hosts.some((host) => host.id === value) && <option value={value}>{hostLabel(hosts, value, overrideSource)}</option>}
    {hosts.map(({ id }) => <option value={id} key={id}>{hostLabel(hosts, id, overrideSource)}</option>)}
  </select></Field>;
}

export function SelectionSummary({ selection, hosts }: { selection: BotSelection; hosts: BotHost[] }) {
  return <dl className="bots-binding">
    <dt>Host</dt><dd title={selection.hostId}>{hostLabel(hosts, selection.hostId, selection.hostSource)}</dd>
    <dt>Harness</dt><dd>{selection.harness ?? 'Not set'} · Bot default</dd>
    <dt>Model</dt><dd>{selection.model ?? 'Not set'} · Bot default</dd>
    <dt>Billing route</dt><dd>{selection.billingRoute}</dd>
  </dl>;
}

export function Binding({ binding, hosts }: { binding: BotRunBinding; hosts: BotHost[] }) {
  return <p>{binding.runner === 'scripted' && <strong>{scriptedLabel} · </strong>}
    <span title={binding.hostId}>{hostLabel(hosts, binding.hostId)}</span> · {binding.harness} · {binding.model} · Billing route: {binding.billingRoute}</p>;
}

export function isPendingJobState(state: BotJobState): boolean {
  return state === 'queued' || state === 'starting' || state === 'running' || state === 'awaiting_owner';
}

export function openAssociatedSession(sessionId: string | null) {
  const state = useStore.getState();
  if (sessionId && state.view === 'bots' && useBotsPreview.getState().status?.enabled && state.sessions.some(({ id }) => id === sessionId)) {
    void state.setActive(sessionId).catch(toastError);
  }
}

export function SessionLink({ sessionId, onOpen }: { sessionId: string | null; onOpen?: (sessionId: string) => void }) {
  const available = useStore((s) => s.sessions.some(({ id }) => id === sessionId));
  if (!sessionId) return null;
  if (onOpen) return <Button onClick={() => onOpen(sessionId)}>Open associated session</Button>;
  return available ? <Button onClick={() => openAssociatedSession(sessionId)}>Open associated session</Button>
    : <p className="muted">Associated session is not available in this window yet.</p>;
}
