/** The harness choices New Session offers, grouped by integration type. Settings → Harnesses lists the same set. */
import type { HarnessDescriptor, HarnessId, PiRuntime } from '../../shared/types';
import { HARNESSES } from '../../shared/harness-meta';

export const INTEGRATION_TYPES = ['SDK', 'CLI / RPC', 'ACP'] as const;
export type HarnessIntegration = { name: string; type: (typeof INTEGRATION_TYPES)[number] };
export type HarnessCard = HarnessIntegration & { descriptor: HarnessDescriptor; runtime?: PiRuntime };

/** `name` only where a card calls the harness something else than its descriptor does. */
const HARNESS_INTEGRATIONS: Record<Exclude<HarnessId, 'native'>, Pick<HarnessIntegration, 'type'> & { name?: string }> = {
  pi: { type: 'CLI / RPC' },
  claude: { name: 'Claude Code', type: 'SDK' },
  codex: { name: 'Codex App Server', type: 'CLI / RPC' },
  'codex-exec': { name: 'Codex Exec', type: 'SDK' },
  cursor: { type: 'SDK' },
  antigravity: { type: 'ACP' },
  freehand: { type: 'ACP' },
  'vocs-harness': { type: 'ACP' },
  acp: { name: 'ACP Agent', type: 'ACP' },
};

export const HARNESS_CARDS = HARNESSES.flatMap<HarnessCard>((descriptor) => {
  if (descriptor.id === 'native') return [];
  const card = { name: descriptor.name, ...HARNESS_INTEGRATIONS[descriptor.id], descriptor };
  return descriptor.id === 'pi' ? [{ ...card, runtime: 'cli' }, { ...card, runtime: 'sdk', type: 'SDK' }] : [card];
});
export const HARNESS_GROUPS = INTEGRATION_TYPES.map((type) => ({ type, cards: HARNESS_CARDS.filter((card) => card.type === type) }));
export const harnessCardLabel = ({ name, type }: HarnessIntegration) => `${name} (${type})`;
/** The name setup copy uses: the two Pi cards are told apart by runtime, not by the group heading alone. */
export const harnessCardSetupName = (card: HarnessCard) => card.runtime === 'sdk' ? 'Pi SDK' : card.name;
/** Stable key for a card, matching the model catalog key (`pi-sdk` for the SDK card). */
export const harnessCardKey = (card: HarnessCard) => card.runtime === 'sdk' ? 'pi-sdk' : card.descriptor.id;
