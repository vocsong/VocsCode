import { z } from 'zod';

// Canonical Ed25519 SubjectPublicKeyInfo (DER, base64). Never a relay device label.
export const machineKey = z.string().regex(/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/);
const id = z.uuidv4().lowercase();
const name = z.string().trim().min(1).max(256);
const text = z.string().min(1).max(65536);
const cursor = z.int().nonnegative();
const machines = { version: z.literal(1), host: machineKey, peer: machineKey };
export const pairing = z.strictObject({ ...machines, hostNonce: id, peerNonce: id }).refine(p => p.host !== p.peer);
export type Pairing = z.infer<typeof pairing>;
export const capabilities = z.strictObject({
  ...machines, features: z.array(z.enum(['start', 'resume', 'stop', 'followUp', 'answer', 'events'])).max(6),
});
const scope = { ...machines, grant: id, job: id };
const control = { ...scope, seq: z.int().positive() };
export const startJob = z.strictObject({
  ...scope, kind: z.literal('start'), bot: name, project: name, prompt: text,
  provider: name.optional(), limit: z.int().min(1).max(32).optional(),
  commit: z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/), runtime: name, model: name,
});
export const computeRequest = z.discriminatedUnion('kind', [
  startJob,
  z.strictObject({ ...control, kind: z.literal('stop') }),
  z.strictObject({ ...control, kind: z.literal('followUp'), prompt: text }),
  z.strictObject({ ...control, kind: z.literal('answer'), approval: id, allow: z.boolean() }),
  z.strictObject({ ...scope, kind: z.literal('resume'), after: cursor }),
]);
export type ComputeRequest = z.infer<typeof computeRequest>;
export const computeReply = z.discriminatedUnion('kind', [
  z.strictObject({ ...scope, kind: z.literal('accepted'), receipt: id }),
  z.strictObject({ ...control, kind: z.literal('applied') }),
  z.strictObject({ ...scope, kind: z.literal('event'), cursor: z.int().positive(), at: cursor,
    channel: z.enum(['session', 'status', 'diff', 'pr']), payload: text }),
  z.strictObject({ ...scope, kind: z.literal('approval'), cursor: z.int().positive(), at: cursor,
    approval: id, action: z.enum(['tool', 'merge']), summary: text }),
]);
export type ComputeReply = z.infer<typeof computeReply>;

export function parseReply(authenticatedHost: string, expected: Pick<ComputeRequest, keyof typeof scope>, raw: unknown) {
  const reply = computeReply.parse(raw);
  if (authenticatedHost !== expected.host || reply.host !== expected.host || reply.peer !== expected.peer ||
      reply.grant !== expected.grant || reply.job !== expected.job || reply.version !== expected.version) {
    throw new Error('Wrong compute reply scope');
  }
  return reply;
}
