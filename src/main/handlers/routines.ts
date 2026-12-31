import { z } from 'zod';
import { ROUTINE_ID, ROUTINES_CHANGED, ROUTINES_CHANNEL } from '../../shared/routines';
import { desktopOnly, type OwnerContents, type SenderEvent } from '../desktop-owner';
import type { RoutineScheduler } from '../routines/scheduler';
import { sessionIdSchema } from './context';

const requestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('listAll') }),
  z.strictObject({ action: z.literal('list'), sessionId: sessionIdSchema }),
  z.strictObject({ action: z.enum(['pause', 'resume', 'remove']), sessionId: sessionIdSchema, id: z.string().length(18).regex(ROUTINE_ID) })
]);

type Service = Pick<RoutineScheduler, 'list' | 'listAll' | 'pause' | 'resume' | 'remove' | 'subscribe'>;
export interface RoutineIpc<Event = unknown> {
  handle(channel: string, handler: (event: Event, request: unknown) => Promise<unknown>): void;
  removeHandler(channel: string): void;
}

/** Desktop-only, like the keep-awake bridge: no routine routes in the remote registry. */
export function registerRoutineHandlers<Event extends SenderEvent>(
  ipc: RoutineIpc<Event>, service: Service, ownerContents: () => OwnerContents | undefined,
  push: (channel: string, payload: unknown) => void
): () => void {
  const serve = desktopOnly(ownerContents, 'Routine requests require the desktop owner frame.', (input) => {
    const parsed = requestSchema.safeParse(input);
    if (!parsed.success) throw new Error('Invalid routine request.');
    const request = parsed.data;
    if (request.action === 'listAll') return service.listAll();
    if (request.action === 'list') return service.list(request.sessionId);
    return service[request.action](request.sessionId, request.id);
  });
  ipc.handle(ROUTINES_CHANNEL, async (event, input) => serve(event, input));
  const unsubscribe = service.subscribe((summaries) => push(ROUTINES_CHANGED, summaries));
  return () => { unsubscribe(); ipc.removeHandler(ROUTINES_CHANNEL); };
}
