import { z } from 'zod';
import type { ComputeReply } from '../shared/bot-compute';
import { decodeUpdate } from '../shared/bot-compute-runner';
import type { ComputeEntry, ComputeJob } from '../shared/bot-compute-view';

const name = z.string().trim().min(1).max(256);
const job = z.uuidv4();
const prompt = z.string().trim().min(1).max(32000);
const limit = z.int().min(1).max(32);
const machine = name;
export const computeCommand = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('default'), machine }),
  z.strictObject({ kind: z.literal('settings'), machine, settings: z.strictObject({ runtime: z.enum(['claude', 'pi']).optional(), model: name.optional(), limit: limit.optional() }) }),
  z.strictObject({ kind: z.literal('hosting'), enabled: z.boolean(), cap: limit }),
  z.strictObject({ kind: z.literal('pairingWindow'), open: z.boolean() }),
  z.strictObject({ kind: z.literal('relay'), enabled: z.boolean() }),
  z.strictObject({ kind: z.literal('direct'), address: name }),
  z.strictObject({ kind: z.enum(['pairRelay', 'link', 'unpair']), peer: name }),
  z.strictObject({ kind: z.enum(['confirm', 'reject']), pairing: job, fingerprint: name }),
  z.strictObject({ kind: z.literal('revoke'), grant: job }),
  z.strictObject({ kind: z.literal('start'), machine, prompt }),
  z.strictObject({ kind: z.literal('resolve'), request: job, machine }),
  z.strictObject({ kind: z.enum(['cancel', 'resume', 'stop']), job }),
  z.strictObject({ kind: z.literal('retarget'), job, machine }),
  z.strictObject({ kind: z.literal('followUp'), job, prompt }),
  z.strictObject({ kind: z.literal('answer'), job, approval: job, allow: z.boolean() }),
]);

export function projectComputeJob(base: Pick<ComputeJob, 'id' | 'title' | 'machine' | 'label' | 'delivery' | 'connected'>,
  frames: ComputeReply[], pending: boolean, missing?: { first: number; last: number }): ComputeJob {
  const history: ComputeEntry[] = [];
  if (missing) history.push({ kind: 'connection', text: `History unavailable: ${missing.first}–${missing.last}` });
  let state = 'Queued';
  let lastUpdate = 0;
  let stopped = false;
  for (const frame of frames) {
    if (!('cursor' in frame)) continue;
    lastUpdate = frame.at;
    if (frame.kind === 'approval') {
      history.push({ kind: 'approval', approval: frame.approval, text: `${frame.action}: ${frame.summary}` });
      continue;
    }
    const update = decodeUpdate(frame);
    if (update.channel === 'status') {
      state = update.value.detail ?? update.value.state;
      stopped = update.value.state === 'stopped';
    } else if (update.channel === 'diff') history.push({ kind: 'diff', text: update.value.patch });
    else if (update.channel === 'pr') history.push({ kind: 'pr', text: update.value.url, url: update.value.url });
    else {
      const v = update.value;
      if (v.kind === 'decision') {
        const card = history.find(e => e.kind === 'approval' && e.approval === v.approval);
        if (card?.kind === 'approval') card.result = v.allow ? 'allowed' : 'denied';
        history.push({ kind: 'decision', text: v.allow ? 'Allowed' : 'Denied' });
      } else if (v.kind === 'tool') history.push({ kind: 'tool', text: `${v.name} · ${v.state}: ${v.summary}` });
      else history.push({ kind: v.kind, text: v.text });
    }
  }
  const controls: ComputeJob['controls'] = ['resume'];
  if (base.delivery === 'accepted' && !pending && !stopped) {
    controls.push('stop');
    if (history.some(e => e.kind === 'approval' && !e.result)) controls.push('answer');
    else controls.push('followUp');
  }
  return { ...base, state, lastUpdate, controls, history };
}
