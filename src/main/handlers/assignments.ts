/** Assignments (docs/ASSIGNMENTS.md): read-only for now, desktop owner only (see handlers.ts). */
import { z } from 'zod';
import type { HandlerContext } from './context';

const getRequest = z.strictObject({ id: z.string().regex(/^a_[a-z0-9]{1,64}$/) });

export function registerAssignmentHandlers({ handle, deps }: HandlerContext): void {
  const assignments = () => {
    if (!deps.assignments) throw new Error('Assignments are not available.');
    return deps.assignments;
  };
  handle('assignments:list', (request) => {
    if (request !== undefined) throw new Error('Invalid Assignments request.');
    return assignments().list();
  });
  handle('assignments:get', (request) => {
    const parsed = getRequest.safeParse(request);
    // Do not reflect the rejected request into the registry's error log.
    if (!parsed.success) throw new Error('Invalid Assignments request.');
    return assignments().detail(parsed.data.id);
  });
}
