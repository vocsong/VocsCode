/** What the app knows about each harness, pinned at the functions that callers use. */
import { expect, it } from 'vitest';
import { HARNESS_ORDER, harnessColor } from '../src/renderer/src/components/analytics/model';
import { hasSessionSpend } from '../src/renderer/src/format';
import { appInstructionScope } from '../src/shared/app-instructions';
import { fastModeSupport } from '../src/shared/fast-mode';
import { HARNESS_BY_ID, HARNESSES } from '../src/shared/harness-meta';
import { harnessShort } from '../src/shared/session-title';
import { sharedSkillSupported } from '../src/shared/shared-skills';
import type { HarnessId } from '../src/shared/types';

const opus = { provider: 'anthropic', model: 'claude-opus-5' };
const gpt = { provider: 'openai', model: 'gpt-5' };
const fast = (id: HarnessId) => [gpt, opus].filter((model) => fastModeSupport(id, model).supported).map((model) => model.provider).join('+') || 'none';

it('keeps the order harnesses are offered in, with the retired one known but never offered', () => {
  expect(HARNESSES.map((h) => h.id)).toEqual(['pi', 'claude', 'codex', 'codex-exec', 'cursor', 'freehand', 'vocs-harness', 'antigravity', 'acp']);
  expect(Object.keys(HARNESS_BY_ID)).toEqual([...HARNESSES.map((h) => h.id), 'native']);
  for (const [id, descriptor] of Object.entries(HARNESS_BY_ID)) expect(descriptor.id).toBe(id);
});

it('keeps every harness’s short name, chart colour, instruction file and feature support', () => {
  const facts = HARNESS_ORDER.map((id) => {
    const harness = id as HarnessId;
    return [id, harnessShort(id), harnessColor(id), appInstructionScope(harness), fast(harness), sharedSkillSupported(harness), hasSessionSpend(id)];
  });
  expect(facts).toEqual([
    ['claude', 'Claude', 'var(--chart-1)', 'claude', 'anthropic', true, true],
    ['codex', 'Codex', 'var(--chart-2)', 'codex', 'openai', true, true],
    ['codex-exec', 'Codex·exec', 'var(--chart-3)', 'codex', 'openai', true, true],
    ['cursor', 'Cursor', 'var(--chart-4)', 'cursor', 'none', false, false],
    ['pi', 'Pi', 'var(--chart-5)', 'pi', 'openai+anthropic', true, true],
    ['antigravity', 'Antigravity', 'var(--chart-6)', 'acp', 'none', true, true],
    ['freehand', 'FreeHand', 'var(--chart-7)', 'acp', 'none', true, false],
    ['vocs-harness', 'Vocs Harness', 'var(--chart-8)', 'acp', 'none', true, false],
    ['acp', 'ACP', 'var(--chart-9)', 'acp', 'none', false, true],
    ['native', 'Native', 'var(--chart-10)', 'native', 'openai+anthropic', false, true]
  ]);
});

it('reads a harness this build does not know as its own id, on the last colour, with its spend shown', () => {
  expect([harnessShort('gone'), harnessColor('gone'), hasSessionSpend('gone')]).toEqual(['gone', 'var(--chart-10)', true]);
  expect(harnessShort('constructor')).toBe('constructor');
});
