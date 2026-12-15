import { z } from 'zod';
import type { ManagedSessionProvenance } from '../shared/session-types';

const base = { version: z.literal(1), botId: z.uuidv4(), runner: z.literal('scripted') };
const provenance = z.union([
  z.strictObject({ ...base, conversationId: z.uuidv4() }),
  z.strictObject({ ...base, jobId: z.uuidv4() })
]);

// The reserved namespace keeps even a row that lost its entire metadata marker managed.
export const newManagedSessionId = (uuid: string): string => `managed_${uuid}`;
export const isManagedSessionId = (id: unknown): boolean => typeof id === 'string' && id.startsWith('managed_');
export const isManagedSession = (meta: { id: string; managed?: unknown } | undefined): boolean =>
  !!meta && (isManagedSessionId(meta.id) || Object.hasOwn(meta, 'managed'));

export function assertOrdinarySession(meta: { id: string; managed?: unknown } | undefined, id?: string): void {
  if (isManagedSession(meta) || isManagedSessionId(id)) throw new Error('This session is managed by Vocs Bots. Use Vocs Bots to access it.');
}

export function readManagedProvenance(meta: { id: string; managed?: unknown }): ManagedSessionProvenance | undefined {
  if (!isManagedSessionId(meta.id)) return undefined;
  const parsed = provenance.safeParse(meta.managed);
  return parsed.success ? parsed.data : undefined;
}
