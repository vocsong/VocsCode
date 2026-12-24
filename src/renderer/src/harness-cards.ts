/** The harness choices New Session offers, grouped by integration type. Settings → Harnesses lists the same set. */
import type { HarnessDescriptor, HarnessId, PiRuntime } from '../../shared/types';
import { HARNESSES } from '../../shared/harness-meta';

export const INTEGRATION_TYPES = ['SDK', 'CLI / RPC', 'ACP'] as const;
export type HarnessIntegration = { name: string; type: (typeof INTEGRATION_TYPES)[number] };
export type HarnessCard = HarnessIntegration & { descriptor: HarnessDescriptor; runtime?: PiRuntime };

const HARNESS_INTEGRATIONS: Record<Exclude<HarnessId, 'native'>, HarnessIntegration> = {
  pi: { name: 'Pi', type: 'CLI / RPC' },
  claude: { name: 'Claude Code', type: 'SDK' },
  codex: { name: 'Codex App Server', type: 'CLI / RPC' },
  'codex-exec': { name: 'Codex Exec', type: 'SDK' },
  cursor: { name: 'Cursor', type: 'SDK' },
  antigravity: { name: 'Google Antigravity', type: 'ACP' },
  freehand: { name: 'FreeHand', type: 'ACP' },
  'vocs-harness': { name: 'Vocs Harness', type: 'ACP' },
  acp: { name: 'ACP Agent', type: 'ACP' },
};

export const HARNESS_CARDS = HARNESSES.flatMap<HarnessCard>((descriptor) => {
  if (descriptor.id === 'native') return [];
  const card = { ...HARNESS_INTEGRATIONS[descriptor.id], descriptor };
  return descriptor.id === 'pi' ? [{ ...card, runtime: 'cli' }, { ...card, runtime: 'sdk', type: 'SDK' }] : [card];
});
export const HARNESS_GROUPS = INTEGRATION_TYPES.map((type) => ({ type, cards: HARNESS_CARDS.filter((card) => card.type === type) }));
export const harnessCardLabel = ({ name, type }: HarnessIntegration) => `${name} (${type})`;
/** The name setup copy uses: the two Pi cards are told apart by runtime, not by the group heading alone. */
export const harnessCardSetupName = (card: HarnessCard) => card.runtime === 'sdk' ? 'Pi SDK' : card.name;
/** Stable key for a card, matching the model catalog key (`pi-sdk` for the SDK card). */
export const harnessCardKey = (card: HarnessCard) => card.runtime === 'sdk' ? 'pi-sdk' : card.descriptor.id;
