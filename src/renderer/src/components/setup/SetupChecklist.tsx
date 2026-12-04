/**
 * New Session's inline fix. When the picked harness can't start a session, its setup steps replace
 * the model panel; when it can but something needs attention, a compact one-step notice sits above
 * the picker. Either way the next action, and a path override, stay inside the dialog.
 */
import { useId, useState } from 'react';
import type { SetupAction, SetupReadiness } from '../../../../shared/setup-steps';
import { Button, Icon, Spinner } from '../ui';
import { useSetupAction } from './useSetupAction';
import { SetupStepMark } from './SetupStepMark';
import './setup.css';

export interface PathSetting {
  label: string;
  value: string;
  /** Saves the override; resolves once Settings has it, so the caller can recheck. */
  save: (value: string) => Promise<void>;
}

export function SetupChecklist({ name, readiness, compact = false, path, onSettled, onOpenSettings, onGuide }: {
  name: string;
  readiness: SetupReadiness;
  /** One-line notice above a working model picker instead of the full checklist. */
  compact?: boolean;
  /** The executable or SDK path this harness reads, editable in place; absent when it has none. */
  path?: PathSetting;
  /** Runs after an install, recheck, path change or completed sign-in, so the dialog reloads its models. */
  onSettled: () => void;
  /** Opens this harness's row in Settings → Harnesses. Closes the dialog. */
  onOpenSettings: () => void;
  /** Opens the setup guide above the dialog, for API-key routes and other options. */
  onGuide: () => void;
}) {
  const actions = useSetupAction(onSettled);
  const [editing, setEditing] = useState(false);
  // While a path save is in flight, no action may start: an install could finish first and clear it.
  const [pathSaving, setPathSaving] = useState(false);
  const locked = !!actions.busy || pathSaving;
  const { next } = readiness;
  const act = (action: SetupAction, device = false) => action.kind === 'path' ? setEditing(true) : void actions.run(action, { device });
  const busyLabel = actions.busy === 'install' ? 'Installing into Vocs Code’s own folder. This can take a few minutes…' : actions.busy === 'login' ? 'Opening sign-in…' : actions.busy === 'recheck' ? 'Checking again…' : null;

  const buttons = (action: SetupAction | undefined, withPath: boolean) => (
    <div className="row gap8 wrap setup-checklist-actions">
      {action && (
        <Button variant="primary" size="sm" disabled={locked} onClick={() => act(action)}>
          {actions.busy === action.kind && <Spinner size={12} />} {action.label}
        </Button>
      )}
      {action?.kind === 'login' && action.id === 'codex' && (
        <Button variant="ghost" size="sm" disabled={locked} onClick={() => act(action, true)}>Use device sign-in</Button>
      )}
      {action?.kind !== 'recheck' && (
        <Button variant="ghost" size="sm" icon="refresh" disabled={locked} onClick={() => void actions.recheck()}>Recheck</Button>
      )}
      {withPath && path && !editing && action?.kind !== 'path' && (
        <Button variant="ghost" size="sm" disabled={locked} onClick={() => setEditing(true)}>Use a different installation…</Button>
      )}
    </div>
  );
  const status = <>
    {busyLabel && <p role="status" className="small"><Spinner size={12} /> {busyLabel}</p>}
    {actions.problem && <div role="alert" className="callout warn">{actions.problem}</div>}
    {actions.notice && <p role="status" className="callout">{actions.notice}</p>}
    {!!actions.log && <details><summary>Installer output</summary><pre className="setup-log">{actions.log.slice(-16000)}</pre></details>}
    {editing && path && <PathEditor path={path} disabled={!!actions.busy} onSaving={setPathSaving} onSaved={() => void actions.recheck()} onOpenSettings={onOpenSettings} />}
  </>;

  if (compact && next) {
    return (
      <section className="setup-notice" aria-label={`${name} setup`} aria-busy={!!actions.busy}>
        <div className="setup-notice-line"><SetupStepMark state={next.state} /><span><strong>{next.title}:</strong> {next.detail}</span></div>
        {buttons(next.action, next.id === 'install')}
        {status}
      </section>
    );
  }

  return (
    <section className="setup-checklist" aria-label={`${name} setup`} aria-busy={!!actions.busy}>
      <div className="setup-checklist-head">
        <strong>{name} isn’t ready yet</strong>
        <span className="muted small">Finish the step below. Your prompt and options stay as they are.</span>
      </div>
      <ol className="setup-checklist-steps">
        {readiness.steps.map((step) => {
          const current = step === next;
          return (
            <li key={step.id} className={`setup-checklist-step is-${step.state}${current ? ' is-next' : ''}`} aria-current={current ? 'step' : undefined}>
              <SetupStepMark state={step.state} />
              <div className="setup-checklist-body">
                <div className="setup-checklist-title">{step.title}</div>
                <div className="setup-checklist-detail">{step.detail}</div>
                {current && buttons(step.action, step.id === 'install')}
              </div>
            </li>
          );
        })}
      </ol>
      {status}
      <p className="muted small setup-checklist-foot">
        <Icon name="info" size={12} /> Models appear here as soon as setup finishes. No restart needed.
        <span className="spacer" />
        <button type="button" className="link-btn" onClick={onGuide}>More options in the setup guide</button>
      </p>
    </section>
  );
}

function PathEditor({ path, disabled, onSaving, onSaved, onOpenSettings }: { path: PathSetting; disabled: boolean; onSaving: (saving: boolean) => void; onSaved: () => void; onOpenSettings: () => void }) {
  const id = useId();
  const [draft, setDraft] = useState(path.value);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const save = async () => {
    if (draft.trim() === path.value.trim()) return;
    setSaving(true); onSaving(true); setProblem(null);
    try { await path.save(draft.trim()); onSaved(); }
    catch (error) { setProblem(`The path wasn’t saved: ${error instanceof Error ? error.message : String(error)}`); }
    finally { setSaving(false); onSaving(false); }
  };
  return (
    <div className="setup-path">
      <label htmlFor={id} className="field-label">{path.label}</label>
      <div className="row gap8">
        <input id={id} value={draft} placeholder="Detected automatically" disabled={disabled || saving}
          onChange={(e) => setDraft(e.target.value)} onBlur={() => void save()} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void save(); } }} />
        {saving && <Spinner size={12} />}
      </div>
      <span className="field-hint">An absolute path. Leave it blank to let Vocs Code find the installation. Saved when you leave the field.</span>
      {problem && <div role="alert" className="callout warn">{problem}</div>}
      <button type="button" className="link-btn small" onClick={onOpenSettings}>All options in Settings → Harnesses (closes this dialog)</button>
    </div>
  );
}
