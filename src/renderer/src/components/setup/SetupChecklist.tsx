/** New Session's inline fix: when the picked harness isn't ready, the model panel shows its setup steps instead. */
import type { SetupReadiness } from '../../../../shared/setup-steps';
import { Button, Icon, Spinner } from '../ui';
import { useSetupAction } from './useSetupAction';
import { SetupStepMark } from './SetupStepMark';
import './setup.css';

export function SetupChecklist({ name, readiness, onSettled, onAdvanced, onGuide }: {
  name: string;
  readiness: SetupReadiness;
  /** Runs after an install, recheck or completed sign-in, so the dialog reloads its models. */
  onSettled: () => void;
  /** Opens this harness's row in Settings → Harnesses, for paths and runtime choices. */
  onAdvanced: () => void;
  /** Opens the setup guide above the dialog, for API-key routes and other options. */
  onGuide: () => void;
}) {
  const actions = useSetupAction(onSettled);
  const { next } = readiness;
  const busyLabel = actions.busy === 'install' ? 'Installing into Vocs Code’s own folder. This can take a few minutes…' : actions.busy === 'login' ? 'Opening sign-in…' : actions.busy === 'recheck' ? 'Checking again…' : null;
  return (
    <section className="setup-checklist" aria-label={`${name} setup`} aria-busy={!!actions.busy}>
      <div className="setup-checklist-head">
        <strong>{name} isn’t ready yet</strong>
        <span className="muted small">Finish the step below. Your prompt and options stay as they are.</span>
      </div>
      <ol className="setup-checklist-steps">
        {readiness.steps.map((step) => {
          const current = step === next;
          const action = current ? step.action : undefined;
          return (
            <li key={step.id} className={`setup-checklist-step is-${step.state}${current ? ' is-next' : ''}`} aria-current={current ? 'step' : undefined}>
              <SetupStepMark state={step.state} />
              <div className="setup-checklist-body">
                <div className="setup-checklist-title">{step.title}</div>
                <div className="setup-checklist-detail">{step.detail}</div>
                {action && (
                  <div className="row gap8 wrap setup-checklist-actions">
                    <Button variant="primary" size="sm" disabled={!!actions.busy} onClick={() => void actions.run(action)}>
                      {actions.busy === action.kind && <Spinner size={12} />} {action.label}
                    </Button>
                    {action.kind === 'login' && action.id === 'codex' && (
                      <Button variant="ghost" size="sm" disabled={!!actions.busy} onClick={() => void actions.run(action, { device: true })}>Use device sign-in</Button>
                    )}
                    {action.kind !== 'recheck' && (
                      <Button variant="ghost" size="sm" icon="refresh" disabled={!!actions.busy} onClick={() => void actions.recheck()}>Recheck</Button>
                    )}
                    {step.id === 'install' && (
                      <Button variant="ghost" size="sm" disabled={!!actions.busy} onClick={onAdvanced}>Use a different installation…</Button>
                    )}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {busyLabel && <p role="status" className="small"><Spinner size={12} /> {busyLabel}</p>}
      {actions.problem && <div role="alert" className="callout warn">{actions.problem}</div>}
      {actions.notice && <p role="status" className="callout">{actions.notice}</p>}
      {!!actions.log && <details><summary>Installer output</summary><pre className="setup-log">{actions.log.slice(-16000)}</pre></details>}
      <p className="muted small setup-checklist-foot">
        <Icon name="info" size={12} /> Models appear here as soon as setup finishes. No restart needed.
        <span className="spacer" />
        <button type="button" className="link-btn" onClick={onGuide}>More options in the setup guide</button>
      </p>
    </section>
  );
}
