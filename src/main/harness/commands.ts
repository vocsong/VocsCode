/** How an adapter publishes the slash commands its engine answers itself (shared/harness-commands.ts). */
import { harnessCommandNames, normalizeHarnessCommands, sameHarnessCommands, type HarnessCommand } from '../../shared/harness-commands';
import type { HarnessContext } from './types';

/**
 * Publishes `commands` as the session's harness commands: the names (aliases included) that drive
 * `/goal` (shared/goal-driver.ts) and the described list the composer offers. An unchanged list is
 * not re-sent, so a harness that re-reports on every start does not push sessions for nothing.
 */
export function reportHarnessCommands(ctx: Pick<HarnessContext, 'session' | 'updateMeta'>, commands: readonly HarnessCommand[]): void {
  const session = ctx.session();
  const list = normalizeHarnessCommands(commands);
  const names = harnessCommandNames(list);
  const current = session.harnessCommands;
  const sameNames = !!current && current.length === names.length && current.every((n, i) => n === names[i]);
  if (sameNames && sameHarnessCommands(session.harnessCommandList, list)) return;
  ctx.updateMeta({ harnessCommands: names, harnessCommandList: shareHarnessCommandList(list) });
}

/** Distinct lists kept for sharing; a profile has a few dozen (one per harness and project). */
const MAX_SHARED_LISTS = 512;
const sharedLists = new Map<string, HarnessCommand[]>();

/**
 * The one shared array for a command list with this content. Every session of a harness in a
 * project reports the same list, and every session push carries every session's list; structured
 * clone (IPC to the window) writes an object it has already written as a reference, so sharing them
 * cuts a large profile's push from 139 copies of the lists to 33. Lists are never changed in place:
 * a report replaces the whole array.
 */
export function shareHarnessCommandList(list: HarnessCommand[]): HarnessCommand[] {
  const key = JSON.stringify(list);
  const shared = sharedLists.get(key);
  if (shared) return shared;
  if (sharedLists.size >= MAX_SHARED_LISTS) sharedLists.clear();
  sharedLists.set(key, list);
  return list;
}
