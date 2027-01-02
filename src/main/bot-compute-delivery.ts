import type { ComputeClient } from './bot-compute-direct-ports';
import { requestCompute } from './bot-compute-direct';
import { resumeCompute } from './bot-compute-channel';
import type { ControllerQueue } from './bot-compute-store';

/** Reconcile on enqueue, startup and reconnect. Each job stays bound to its original host.
 * A failed raw dial leaves an unsent job editable; after a stream opens only exact retries are safe. */
export class ComputeDelivery {
  private readonly active = new Map<string, Promise<void>>();
  constructor(private queue: ControllerQueue, private client: (host: string) => ComputeClient) {}

  sync(job: string): Promise<void> {
    const prior = this.active.get(job);
    if (prior) return prior;
    const work = this.exchange(job).finally(() => this.active.delete(job));
    this.active.set(job, work);
    return work;
  }
  private async exchange(job: string) {
    const current = () => {
      const entry = this.queue.list().find(e => e.start.job === job);
      if (!entry) throw Error('Compute job cancelled');
      return entry;
    };
    const { start, receipt } = current();
    const { host, version, peer, grant } = start;
    const client = this.client(host);
    if (!receipt) {
      await requestCompute({ ...client, dial: async () => {
        const stream = await client.dial();
        try {
          if (JSON.stringify(current().start) !== JSON.stringify(start)) throw Error('Compute target changed');
          this.queue.attempt(job);
          return stream;
        } catch (error) { stream.destroy(); throw error; }
      } }, start, async reply => {
        if (reply.kind !== 'accepted') throw Error('Expected admission receipt');
        this.queue.accept(host, reply);
      });
      if (!current().receipt) throw Error('Unconfirmed admission');
    }
    const { pending } = current();
    if (pending) {
      try { await requestCompute(client, pending, async reply => this.queue.applied(host, reply)); }
      catch (error) {
        if (pending.kind !== 'answer') throw error;
        // A local host decision may have won while the controller was answering.
      }
    }
    const after = current().cursor;
    const batch = await resumeCompute(client, { version, peer, host, grant, job, kind: 'resume', after });
    this.queue.reconcile(job, after, batch.frames);
    if (pending && current().pending?.seq === pending.seq) throw Error('Unconfirmed control');
  }
}
