/** How a sidebar row opens in a split pane, whatever it stands for: a session, a bot's chat or a job. */
import type { DragEvent, MouseEvent } from 'react';
import { isMac, modKey } from '../../api';
import { canSplit, paneShowing, SESSION_DRAG_TYPE } from '../../panes';
import { useStore } from '../../store';
import type { ContextMenuItem } from '../ContextMenu';

/** Cmd+click on macOS and Ctrl+click elsewhere open a row on the right. */
export const clickedPane = (e: MouseEvent): 'right' | undefined => ((isMac ? e.metaKey : e.ctrlKey) ? 'right' : undefined);

/** Gives a row's drag the session a pane shows when it is dropped there. */
export function carrySession(e: DragEvent, sessionId: string): void {
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', sessionId);
  e.dataTransfer.setData(SESSION_DRAG_TYPE, sessionId);
}

/** "Open to the side": a new pane beside the active one, while there is room for another. `sessionId` is absent while there is none yet. */
export function openToSide(sessionId: string | undefined, open: () => void): ContextMenuItem[] {
  const { layout, activeId } = useStore.getState();
  if (!canSplit(layout) || !activeId || (sessionId && paneShowing(layout, sessionId))) return [];
  return [{ label: 'Open to the side', icon: 'splitRight', hint: `${modKey}+click`, onSelect: open }];
}
