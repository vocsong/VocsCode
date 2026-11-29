/** Assignments (docs/ASSIGNMENTS.md): desktop owner only (see handlers.ts). */
import { z } from 'zod';
import type { SessionConfig } from '../../shared/types';
import { localAbsolutePath, type HandlerContext } from './context';

const getRequest = z.strictObject({ id: z.string().regex(/^a_[a-z0-9]{1,64}$/) });

const createRequest = z.strictObject({
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
  // The session manager validates the rest of the Lead's settings, as it does for New Session.
  config: z.looseObject({ harness: z.string().min(1).max(64), projectRoot: z.string().min(1).max(4096) }),
  brief: z.string().max(20_000).regex(/\S/),
  title: z.string().max(120).optional(),
  criteria: z.array(z.string().min(1).max(1_000)).max(20).optional(),
  variant: z.enum(['feature', 'bug', 'ui', 'investigate']).optional(),
  issueUrl: z.string().regex(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d{1,9}$/).optional(),
  createIssue: z.boolean().optional()
});

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  // Do not reflect the rejected request into the registry's error log.
  if (!parsed.success) throw new Error('Invalid Assignments request.');
  return parsed.data;
}

export function registerAssignmentHandlers({ handle, deps }: HandlerContext): void {
  const assignments = () => {
    if (!deps.assignments) throw new Error('Assignments are not available.');
    return deps.assignments;
  };
  handle('assignments:list', (request) => {
    if (request !== undefined) throw new Error('Invalid Assignments request.');
    return assignments().list();
  });
  handle('assignments:get', (request) => assignments().detail(parse(getRequest, request).id));
  handle('assignments:create', (request) => {
    const req = parse(createRequest, request);
    if (!localAbsolutePath(req.config.projectRoot)) throw new Error('Invalid Assignments request.');
    if (!deps.mission) throw new Error('Mission mode is not available here.');
    return deps.mission.createAssignment({ ...req, config: req.config as unknown as SessionConfig });
  });
}
