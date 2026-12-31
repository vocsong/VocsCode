/** How the session runs: reasoning effort, permissions (only the levels the harness offers) and fast mode. */
import { useId } from 'react';
import type { EffortLevel, PermissionMode } from '../../../../shared/types';
import { FAST_MODE_COST_WARNING } from '../../../../shared/fast-mode';
import { PERMISSION_MODE_LABELS, permissionModeHint } from '../../../../shared/harness-meta';
import { Field, Toggle } from '../ui';
import type { HarnessChoice } from './useHarnessChoice';

export function RunOptions({ choice, creating }: { choice: HarnessChoice; creating: boolean }) {
  const {
    harness, descriptor, modes, modelsLoading, selectedModel, setEffort, effortOptions, noEffort, selectedEffort,
    fastSupport, fastMode, setFastMode, mode, setMode
  } = choice;
  const permissionsId = useId();
  const permissionsHintId = useId();
  const fastModeLabelId = useId();

  return (
    <section className="ns-span2 ns-run-options">
      <Field label="Reasoning effort">
        <select value={selectedEffort} onChange={(e) => setEffort(e.target.value as EffortLevel | '')} disabled={!descriptor.capabilities.effort || noEffort} title={noEffort ? `${selectedModel?.displayName ?? 'This model'} does not support reasoning effort` : undefined}>
          <option value="">{noEffort ? 'Not supported' : 'Default'}</option>
          {effortOptions.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
      </Field>
      <div className="field">
        <label className="field-label" htmlFor={permissionsId}>Permissions</label>
        <select
          id={permissionsId}
          aria-describedby={permissionsHintId}
          value={mode}
          onChange={(e) => setMode(e.target.value as PermissionMode)}
        >
          {modes.map((m) => (
            <option key={m} value={m}>
              {PERMISSION_MODE_LABELS[m].label}
            </option>
          ))}
        </select>
        <span id={permissionsHintId} className="field-hint">{permissionModeHint(harness, mode)}</span>
      </div>
      <div className="field ns-fast-mode" role="group" aria-labelledby={fastModeLabelId}>
        <span id={fastModeLabelId} className="field-label">Fast mode</span>
        <div className="ns-fast-mode-control">
          <Toggle checked={fastSupport.supported && fastMode} onChange={setFastMode} disabled={creating || modelsLoading || !fastSupport.supported} ariaLabel="Fast mode" />
        </div>
        <span className="field-hint">{FAST_MODE_COST_WARNING}</span>
        {!fastSupport.supported && <span className="field-hint">{fastSupport.reason ?? 'Fast mode is not supported on this route.'}</span>}
      </div>
      {!descriptor.capabilities.approvals && mode !== 'plan' && <div className="ns-span2 callout warn">This harness cannot ask for approval; the sandbox mode is the only safety boundary.</div>}
    </section>
  );
}
