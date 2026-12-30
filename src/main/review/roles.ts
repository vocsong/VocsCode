/**
 * Which harness, model and effort a session of a job runs on, and what reviewers are told. This is the only
 * place that chooses them, so builders and reviewers can't drift apart. Today the role changes nothing; a
 * setting per role would be one more source in here.
 */
import { botEffort, type Bot, type BotJob } from '../../shared/bots';
import type { ModelFamily, ReviewIndependence, SessionRole, SettingSource } from '../../shared/review';
import type { AppSettings, EffortLevel, HarnessId, ModelRef } from '../../shared/types';

export interface RoleSession {
  harness: HarnessId;
  model?: ModelRef;
  effort?: EffortLevel;
  /** Where each value came from, kept with a review. */
  source: { harness: SettingSource; model: SettingSource; effort: SettingSource };
}

type RoleSettings = Pick<AppSettings, 'defaultEffort' | 'defaultModelByHarness'>;

/** Read when a session is opened, so one that runs already is never changed to match. `call`: a level asked for this one session, which the caller has checked. */
export function resolveRoleSession(_role: SessionRole, job: Pick<BotJob, 'jobHarness' | 'effort'>, bot: Pick<Bot, 'harness' | 'model' | 'effort'>, settings: RoleSettings, call: { effort?: EffortLevel } = {}): RoleSession {
  const harness = job.jobHarness ?? bot.harness;
  // A model is never passed to another harness than the one it was chosen for.
  const model = job.jobHarness ? settings.defaultModelByHarness[harness] : bot.model;
  const effort = call.effort ?? job.effort ?? botEffort(bot, settings.defaultEffort);
  return {
    harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}),
    source: {
      harness: job.jobHarness ? 'job' : 'bot',
      model: !model ? 'none' : job.jobHarness ? 'app' : 'bot',
      effort: call.effort ? 'call' : job.effort ? 'job' : bot.effort ? 'bot' : settings.defaultEffort ? 'app' : 'none'
    }
  };
}

const FAMILIES: readonly [RegExp, ModelFamily][] = [
  [/claude|\b(?:fable|opus|sonnet|haiku)\b/, 'claude'], [/\bgpt|codex|(?:^|\/)o\d/, 'gpt'], [/gemini/, 'gemini'], [/grok/, 'grok'], [/deepseek/, 'deepseek'],
  [/qwen/, 'qwen'], [/\bglm/, 'glm'], [/kimi/, 'kimi'], [/mistral|devstral|codestral/, 'mistral'], [/llama/, 'llama'], [/minimax/, 'minimax']
];

/** From the model a harness said it ran, never from the harness's name. */
export const modelFamily = (model: string | undefined): ModelFamily => FAMILIES.find(([name]) => name.test((model ?? '').toLowerCase()))?.[1] ?? 'unknown';

export function independence(builder: string | undefined, reviewer: string | undefined): ReviewIndependence {
  const [one, other] = [modelFamily(builder), modelFamily(reviewer)];
  return one === 'unknown' || other === 'unknown' ? 'unknown' : one === other ? 'same' : 'different';
}
