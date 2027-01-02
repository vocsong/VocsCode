import { z } from 'zod';
import { computeReply, startJob, type ComputeRequest } from './bot-compute';

export type Start = z.infer<typeof startJob>;
export type Control = Exclude<ComputeRequest, Start | { kind: 'resume' }>;
const text = z.string().min(1).max(60000);
export const update = z.discriminatedUnion('channel', [
  z.strictObject({ channel: z.literal('session'), value: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.enum(['user', 'assistant']), text }),
    z.strictObject({ kind: z.literal('tool'), name: text, summary: text, state: z.enum(['running', 'done', 'failed']) }),
    z.strictObject({ kind: z.literal('decision'), approval: startJob.shape.job, allow: z.boolean() }),
  ]) }),
  z.strictObject({ channel: z.literal('status'), value: z.strictObject({
    state: z.enum(['queued', 'running', 'blocked', 'done', 'failed', 'stopped']), detail: text.optional(),
  }) }),
  z.strictObject({ channel: z.literal('diff'), value: z.strictObject({ patch: text }) }),
  z.strictObject({ channel: z.literal('pr'), value: z.strictObject({ url: z.url({ protocol: /^https$/ }).max(2048) }) }),
]);
export type Update = z.infer<typeof update>;
export function decodeUpdate(raw: unknown): Update {
  const frame = computeReply.parse(raw);
  if (frame.kind !== 'event') throw new Error('Expected compute event');
  return update.parse({ channel: frame.channel, value: JSON.parse(frame.payload) });
}
