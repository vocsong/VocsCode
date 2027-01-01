/** How a review runs on each harness that can hold one: what it takes from that harness's own settings, who gets the code, and its gate. */
import { PiCopyGate } from '../../../resources/pi/review-gate';
import type { ReviewHarness } from '../../shared/review';
import { harnessShort } from '../../shared/session-title';
import type { AppSettings, EffortLevel, HarnessId, ModelRef, PiRuntime } from '../../shared/types';
import { piReviewSettings, piSendsTo } from '../harness/pi-review';
import { CopyGate, type ReviewGate } from './gate';
import { claudeFileSettings, managedHooks, sendsTo } from './roles';

interface Reviewer {
  /** `roots`: the builder's folder first, then the project's. `model`: the one chosen in the app, if any. Settings only fill in what the app leaves open. `held`: why no review can run with them. */
  settings(app: AppSettings, model: ModelRef | undefined, builder: { roots: readonly [string, ...string[]]; piRuntime?: PiRuntime }): Promise<{ held?: string; model?: ModelRef; effort?: EffortLevel }>;
  /** In words, and the address a launch is held to. */
  sendsTo(app: AppSettings, model: ModelRef | undefined): Promise<{ held?: string; name: string; route: string }>;
  gate(root: string): ReviewGate;
}

export const REVIEWERS: Record<ReviewHarness, Reviewer> = {
  claude: {
    settings: async (app, _model, { roots: [cwd] }) => {
      const { model, ...file } = await claudeFileSettings(app.claude.settingSources, cwd);
      const held = file.held ?? await managedHooks();
      return { ...file, ...(held ? { held } : {}), ...(model ? { model: { provider: 'anthropic', model } } : {}) };
    },
    sendsTo: async (app, model) => sendsTo(app, model),
    gate: (root) => new CopyGate(root)
  },
  pi: {
    settings: (app, model, { roots, piRuntime }) => piReviewSettings(app, piRuntime, model, roots),
    // Without a model it is held already.
    sendsTo: async (app, model) => model ? piSendsTo(app, model) : { name: '', route: '' },
    gate: (root) => new PiCopyGate(root)
  }
};

/** Why no review runs on a harness, to follow its name. Antigravity: S11 in docs/specs/2026-12-30-native-review-slices.md says what was tried and what would change it. */
const UNBOUNDED: Partial<Record<HarnessId, string>> = {
  antigravity: 'which can use some tools without asking the app first, so a reviewer could leave its copy'
};
export const runsOnUnbounded = (who: string, harness: HarnessId): string =>
  `Waiting for a supported review session. ${who} runs on ${harnessShort(harness)}, ${UNBOUNDED[harness] ?? `and the app can’t yet keep a ${harnessShort(harness)} reviewer inside its copy`}. Not reviewed.`;
