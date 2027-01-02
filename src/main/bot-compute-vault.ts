import { join } from 'node:path';
import { computeKeyId } from './bot-compute-direct';
import { computeController, computePinsId } from './bot-compute-transport';
import { SecretStore } from './secrets';

/** Separate from the provider vault: no provider ID can resolve to a compute private key.
 * Call once on explicit compute setup, never as a side effect of ordinary local chat. */
export async function openComputeVault(userData: string) {
  const store = new SecretStore(join(userData, 'bot-compute'), undefined, {
    keychainOnly: [computeKeyId, computePinsId],
  });
  await store.load();
  return computeController(store);
}
