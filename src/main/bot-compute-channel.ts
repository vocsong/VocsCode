import type { KeyObject } from 'node:crypto';
import type { ComputeReply, ComputeRequest } from '../shared/bot-compute';
import { decodeUpdate } from '../shared/bot-compute-runner';
import { identity } from './bot-compute';
import { requestCompute } from './bot-compute-direct';
import type { ComparePair, ComputeClient } from './bot-compute-direct-ports';
import type { HostRunner } from './bot-compute-runner';
import { pairingHost } from './bot-compute-transport';

export function runnerChannel(runner: HostRunner, key: KeyObject, compare: ComparePair, failed: () => void, now = Date.now) {
  if (runner.configuration().host !== identity(key)) throw new Error('Wrong compute vault');
  return pairingHost({
    key, compare, enabled: () => runner.configuration().enabled,
    begin: async (peer, nonce) => runner.begin(peer, nonce),
    accept: async (pair, proof, compared) => runner.accept(pair, proof, key, compared),
    paired: async peer => runner.configuration().peers.includes(peer),
    lookupGrant: (peer, project) => runner.lookupGrant(peer, project),
    async receive(peer, request, send, signal) {
      if (signal.aborted) return;
      if (request.kind !== 'resume') {
        const reply = runner.priorControl(peer, request) ?? runner.receive(peer, request);
        // Dispatch belongs to the host even if the receipt never reaches the controller.
        void runner.pump().catch(failed);
        if (reply && !Array.isArray(reply)) await send(reply);
        return;
      }
      const job = runner.list().find(j => j.start.job === request.job && j.start.peer === peer);
      if (!job) throw new Error('Compute history unavailable');
      // Only advance to the retained floor, never past an available frame. Runner still
      // verifies the full scope, policy and grant. Preserve original cursors on the wire.
      const after = Math.max(request.after, job.cursor - job.history.length);
      const frames = runner.receive(peer, { ...request, after });
      if (!Array.isArray(frames)) throw new Error('Compute history unavailable');
      for (const frame of frames) {
        if (signal.aborted) return;
        if (!('cursor' in frame)) throw new Error('Invalid history');
        // Recheck the grant and policy without copying the remaining batch on every send.
        runner.history(peer, request.job, job.cursor);
        await send(frame);
      }
    },
  }, now);
}

type HistoryFrame = Extract<ComputeReply, { cursor: number }>;
/** Commit the validated batch and an explicit unavailable range together, only after a
 * clean end-of-stream. Never fill gaps with fabricated events or infer an approval result. */
export async function resumeCompute(client: ComputeClient, request: Extract<ComputeRequest, { kind: 'resume' }>) {
  const frames: HistoryFrame[] = [];
  let missing: { first: number; last: number } | undefined;
  let cursor = request.after;
  await requestCompute(client, request, async frame => {
    if (!('cursor' in frame) || frames.length >= 256 || frame.cursor <= cursor) throw new Error('Invalid history cursor');
    if (frame.cursor !== cursor + 1) {
      if (frames.length) throw new Error('Non-contiguous history');
      missing = { first: cursor + 1, last: frame.cursor - 1 };
    }
    if (frame.kind === 'event') decodeUpdate(frame);
    frames.push(frame);
    cursor = frame.cursor;
  });
  if (missing && frames.length !== 256) throw new Error('Incomplete retained history');
  return { frames, missing, cursor };
}
