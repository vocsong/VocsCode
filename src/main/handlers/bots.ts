/**
 * IPC handlers for Vocs Bots operations.
 */
import type { HandlerContext } from './context';

export function registerBotHandlers(ctx: HandlerContext): void {
  const { deps, handle } = ctx;
  const { botStore, botSelector } = deps;

  if (!botStore || !botSelector) {
    return;
  }

  handle('bots:list', async () => {
    return botStore.list();
  });

  handle('bots:get', async ({ id }) => {
    return botStore.get(id) ?? null;
  });

  handle('bots:createFromTemplate', async ({ templateId }) => {
    return botStore.createFromTemplate(templateId);
  });

  handle('bots:update', async ({ id, patch }) => {
    return botStore.update(id, patch);
  });

  handle('bots:archive', async ({ id }) => {
    return botStore.archive(id);
  });

  handle('bots:unarchive', async ({ id }) => {
    return botStore.unarchive(id);
  });

  handle('bots:listProposals', async () => {
    return botSelector.listPendingProposals();
  });

  handle('bots:listJobs', async ({ botId }) => {
    return botStore.loadJobs(botId);
  });

  handle('bots:auditEvents', async ({ botId, jobId }) => {
    return botStore.loadAuditEvents(botId, jobId);
  });
}
