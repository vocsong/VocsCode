/** The user's two switches for fewer repeated checks and for holding work back. In the reviews' file, which an older version leaves as it is. */
import { z } from 'zod';
import type { Tuning } from '../../shared/verification';
import type { ReviewStore } from '../review/store';

const schema = z.looseObject({ v: z.literal(1), reuse: z.boolean(), limits: z.boolean() });
const OFF: Tuning = { reuse: false, limits: false };

/** What can't be read counts as off. */
export function tuningOf(store: ReviewStore): Tuning {
  const { data } = schema.safeParse(store.problem ? undefined : store.current.tuning);
  return data ? { reuse: data.reuse, limits: data.limits } : OFF;
}

/** Only the user's window comes here. */
export async function setTuning(store: ReviewStore, change: Partial<Tuning>): Promise<void> {
  if (store.problem) throw new Error(store.problem);
  await store.update((draft) => { draft.tuning = { v: 1, ...tuningOf(store), ...change }; });
}
