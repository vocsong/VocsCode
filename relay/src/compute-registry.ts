import { deviceKey, type DeviceRecord } from './devices';
import type { RelayStore } from './storage';
import { isAccountId, isLegacyAccountId } from './account';

export interface ComputeLeases {
  renew(path: string, lease: string): Promise<{ account: string; binding: string; until: number } | null>;
}
import { computeAccountHint } from '../../src/shared/compute-host-id';
export const opaque = /^[A-Za-z0-9_-]{43}$/;
export function enrollment(record: DeviceRecord | undefined, device: string) {
  if (!record || record.kind !== 'host' || record.deviceId !== device || !record.generation || !/^[\w-]{1,128}$/.test(record.generation)) return null;
  const { x, y, kty, crv } = record.pub.sig;
  if (kty !== 'EC' || crv !== 'P-256' || !x || !y || !opaque.test(x) || !opaque.test(y)) return null;
  return { generation: record.generation, x, y };
}
export async function lookupEnrollment(store: RelayStore, account: string, device: string) {
  if (!isAccountId(account) || isLegacyAccountId(account) || computeAccountHint(device) !== account) return null;
  const key = deviceKey(account, device);
  // Backfill pre-compute enrollments exactly once, without holding a lock across any RPC.
  return store.transaction(async tx => {
    const record = await tx.get<DeviceRecord>(key);
    if (record?.kind === 'host' && record.deviceId === device && record.generation === undefined) {
      record.generation = crypto.randomUUID();
      await tx.put(key, record);
    }
    return enrollment(record, device);
  });
}
export async function computeBinding(account: string, device: string, entry: NonNullable<ReturnType<typeof enrollment>>) {
  const bytes = new TextEncoder().encode(JSON.stringify([account, device, entry.generation, entry.x, entry.y]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
