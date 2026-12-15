import type { BotCapabilityStatus } from '../../shared/bots';

/** Production has no runner installation, lookup or construction path. */
export const productionBotCapabilities: Readonly<BotCapabilityStatus> = Object.freeze({
  execution: 'blocked', runners: Object.freeze([])
});
