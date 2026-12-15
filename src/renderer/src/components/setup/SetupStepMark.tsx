/** The round step marker shared by New Session's checklist and the Settings rows. */
import type { StepState } from '../../../../shared/setup-steps';
import { Icon, Spinner } from '../ui';

const LABEL: Record<StepState, string> = { done: 'Done', todo: 'Needs you', unknown: 'Not checked', checking: 'Checking' };

export function SetupStepMark({ state }: { state: StepState }) {
  return (
    <span className={`setup-mark is-${state}`} role="img" aria-label={LABEL[state]}>
      {state === 'done' ? <Icon name="check" size={12} /> : state === 'checking' ? <Spinner size={10} /> : state === 'todo' ? '!' : '–'}
    </span>
  );
}
