import type { McpServerDef } from '../../shared/types';
import { MEMORY_GATEWAY_TOKEN_ENV, MEMORY_GATEWAY_URL_ENV, VOCS_MEMORY_SERVER_ID } from './memory';

export interface GatewayServer {
  readonly id: string;
  readonly urlEnv: string;
  readonly credentialEnv: string;
  readonly label: string;
  readonly title: string;
}

/** App-owned stdio servers carrying per-session credentials. Pi's standalone mirror is pinned by tests. */
export const GATEWAY_SERVERS: readonly GatewayServer[] = [
  { id: 'vocs-bots', urlEnv: 'VOCS_BOTS_URL', credentialEnv: 'VOCS_BOTS_TOKEN', label: 'bot', title: 'Bot' },
  { id: 'vocs-merge', urlEnv: 'VOCS_MERGE_URL', credentialEnv: 'VOCS_MERGE_TOKEN', label: 'merge', title: 'Merge request' },
  { id: VOCS_MEMORY_SERVER_ID, urlEnv: MEMORY_GATEWAY_URL_ENV, credentialEnv: MEMORY_GATEWAY_TOKEN_ENV, label: 'memory', title: 'Memory' }
];

/** Route even a partial gateway descriptor away from files and argv. */
export function isGatewayDefinition(def: McpServerDef, gateway: GatewayServer): boolean {
  return def.id === gateway.id && (def.env?.[gateway.urlEnv] !== undefined || def.env?.[gateway.credentialEnv] !== undefined);
}
