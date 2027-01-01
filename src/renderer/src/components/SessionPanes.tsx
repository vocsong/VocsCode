/**
 * The conversation workspace: one pane, or several side by side or stacked, each a full session view
 * (header, transcript, composer) over the shared store. A single pane renders exactly the app as it
 * was; the split chrome — active outline, divider, close — appears only once there are two.
 *
 * Every pane is a separate component instance keyed by pane id, so each keeps its own scroll and
 * follow state, and a pane re-renders only when its own session's transcript or metadata changes.
 */
import React, { useEffect, useRef, useState } from 'react';
import { resizeObserver } from '../resize-observer';
import { hasLiveWork, isParkedStatus } from '@shared/ongoing';
import { sessionTitleText } from '@shared/session-title';
import { extractDroppedFiles, isFileDrag } from '../attachments';
import { MIN_PANE_PX, SESSION_DRAG_TYPE, dropZoneAt, visiblePaneSessions, type DropZone, type PaneLayout, type SessionPane } from '../panes';
import { useLiveBuilders } from '../live-builders';
import { sortSessionRows } from '../sessionOrder';
import { toastError, useStore } from '../store';
import { BotDecisions } from './bots/BotDecisions';
import { Composer } from './Composer';
import { Header } from './Header';
import { SessionTitle } from './SessionTitle';
import { Transcript } from './Transcript';
import { Button, StatusDot } from './ui';

/** Shares sum to 1, but CSS leaves free space unfilled when grow factors sum below 1; scale them up. */
const grow = (share: number) => Math.round(share * 1000);

export function SessionPanes({ empty }: { empty: React.ReactNode }) {
  const layout = useStore((s) => s.layout);
  const ref = useRef<HTMLDivElement>(null);
  const [narrow, setNarrow] = useState(false);
  const split = layout.panes.length > 1;
  const minTotal = layout.panes.length * MIN_PANE_PX[layout.orientation];

  // Too little room for every pane at its minimum: show only the active one rather than squeezing
  // two unreadable views. The others stay mounted, so nothing is lost when the window grows again.
  useEffect(() => {
    const el = ref.current;
    if (!el || !split || typeof ResizeObserver === 'undefined') {
      setNarrow(false);
      return;
    }
    const check = () => {
      const size = layout.orientation === 'horizontal' ? el.clientWidth : el.clientHeight;
      setNarrow(size > 0 && size < minTotal);
    };
    check();
    const ro = resizeObserver('sessionPanes', check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [split, layout.orientation, minTotal]);

  // What is on screen decides whether a finished turn was seen (useSessionViewing). Another view
  // replacing the panes unmounts them, so nothing counts as visible then.
  const visibleKey = visiblePaneSessions(layout, narrow).join('\n');
  useEffect(() => {
    useStore.setState({ visibleSessionIds: visibleKey ? visibleKey.split('\n') : [] });
  }, [visibleKey]);
  useEffect(() => () => useStore.setState({ visibleSessionIds: [] }), []);

  return (
    <div ref={ref} className={`panes panes-${layout.orientation}${split ? ' split' : ''}${narrow ? ' narrow' : ''}`} data-testid="session-panes">
      {layout.panes.map((pane, i) => (
        <React.Fragment key={pane.id}>
          {i > 0 && <PaneDivider layout={layout} index={i} container={ref} />}
          <PaneView pane={pane} active={pane.id === layout.activePaneId} split={split} size={layout.sizes[i] ?? 1} empty={empty} />
        </React.Fragment>
      ))}
    </div>
  );
}

function PaneView({ pane, active, split, size, empty }: { pane: SessionPane; active: boolean; split: boolean; size: number; empty: React.ReactNode }) {
  const session = useStore((s) => (pane.sessionId ? s.sessions.find((x) => x.id === pane.sessionId) : undefined));
  const [zone, setZone] = useState<DropZone | null>(null);
  const [fileOver, setFileOver] = useState(false);
  const attach = useRef<((files: File[]) => void) | null>(null);
  const focus = () => {
    if (!active) useStore.getState().focusPane(pane.id);
  };

  const isSessionDrag = (e: React.DragEvent) => e.dataTransfer.types.includes(SESSION_DRAG_TYPE);
  const onDragOver = (e: React.DragEvent<HTMLElement>) => {
    if (!isSessionDrag(e)) return;
    // Capture phase: the composer's own file drop must not see a session being dragged.
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'move';
    const next = dropZoneAt(useStore.getState().layout, e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
    setZone((z) => (z === next ? z : next));
  };
  const onDragLeave = (e: React.DragEvent<HTMLElement>) => {
    const next = e.relatedTarget as Node | null;
    if (next && e.currentTarget.contains(next)) return;
    setZone(null);
    setFileOver(false);
  };

  // Files dragged in from the OS attach to this pane's composer, wherever on the pane they land.
  const onFileDragOver = (e: React.DragEvent<HTMLElement>) => {
    // A question card under the pointer takes pictures for its own answer, and has said so already.
    if (e.defaultPrevented) return setFileOver(false);
    if (!isFileDrag(e.dataTransfer) || !attach.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setFileOver(true);
  };
  const onFileDrop = (e: React.DragEvent<HTMLElement>) => {
    if (!isFileDrag(e.dataTransfer)) return;
    if (e.defaultPrevented) {
      setFileOver(false);
      focus();
      return;
    }
    // Never let a dropped file navigate the window away, even where it cannot be attached.
    e.preventDefault();
    setFileOver(false);
    const target = attach.current;
    if (!target) return;
    const dropped = extractDroppedFiles(e.dataTransfer, (name) =>
      useStore.getState().toast(`${name} is a folder — attach the files inside it, or mention it with @.`, 'error')
    );
    if (!dropped.length) return;
    focus();
    target(dropped);
  };
  const onDrop = (e: React.DragEvent<HTMLElement>) => {
    if (!isSessionDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    const sessionId = e.dataTransfer.getData(SESSION_DRAG_TYPE);
    const at = dropZoneAt(useStore.getState().layout, e.currentTarget.getBoundingClientRect(), e.clientX, e.clientY);
    setZone(null);
    if (sessionId) useStore.getState().dropSession(pane.id, at, sessionId);
  };

  return (
    <section
      className={`pane${active ? ' active' : ''}`}
      data-pane-id={pane.id}
      data-testid="session-pane"
      aria-label={split ? `${session ? sessionTitleText(session) : 'Empty pane'}${active ? ' (active pane)' : ''}` : undefined}
      style={split ? { flexGrow: grow(size) } : undefined}
      onPointerDownCapture={focus}
      onFocusCapture={focus}
      onDragOverCapture={onDragOver}
      onDragOver={onFileDragOver}
      onDragLeave={onDragLeave}
      onDropCapture={onDrop}
      onDrop={onFileDrop}
    >
      {session ? (
        <>
          <Header session={session} paneId={pane.id} />
          {/* A session opens at its end, whatever the one before it was scrolled to. Keys here must differ. */}
          <Transcript key={`transcript-${session.id}`} session={session} active={active} />
          {/* Its own key: with the composer’s, React leaves old copies of both behind. */}
          <BotDecisions key={`decisions-${session.id}`} session={session} />
          {session.config.harness === 'native' ? (
            <div className="composer"><div className="composer-handoff" role="status">
              Native loop is retired. Choose another harness in the header to continue. You can discard the handoff before sending.
            </div></div>
          ) : session.bot?.role === 'review' ? (
            <div className="composer"><div className="composer-handoff" role="status">This reviewer only reads. Its result is where the review was started, and nobody can write to it.</div></div>
          ) : <Composer key={session.id} session={session} attachRef={attach} />}
        </>
      ) : split ? (
        <PanePicker pane={pane} />
      ) : (
        empty
      )}
      {zone && <div className={`pane-drop pane-drop-${zone}`} aria-hidden />}
      {fileOver && !zone && (
        <div className="pane-drop pane-drop-files" data-testid="file-drop-overlay" aria-hidden>
          <span>Drop to attach</span>
        </div>
      )}
    </section>
  );
}

/** What a freshly split pane shows until a session is chosen for it. */
function PanePicker({ pane }: { pane: SessionPane }) {
  const sessions = useStore((s) => s.sessions);
  const layout = useStore((s) => s.layout);
  const builders = useLiveBuilders();
  const shown = new Set(layout.panes.map((p) => p.sessionId));
  const choices = sortSessionRows(sessions.filter((s) => !s.archived && !shown.has(s.id))).slice(0, 8);
  const open = (id: string) => void useStore.getState().setActive(id).catch(toastError);
  return (
    <div className="pane-picker">
      <div className="pane-picker-head">
        <span className="pane-picker-title">Open a session in this pane</span>
        <Button variant="ghost" size="sm" icon="x" title="Close pane" aria-label="Close pane" onClick={() => useStore.getState().closePane(pane.id)} />
      </div>
      <p className="muted small">Pick one below, click one in the sidebar, or drag it here. Each pane keeps its own session running.</p>
      {choices.length > 0 ? (
        <div className="pane-picker-list" role="list">
          {choices.map((session) => (
            <button key={session.id} type="button" role="listitem" className="pane-picker-item" onClick={() => open(session.id)}>
              <StatusDot status={isParkedStatus(session.status) && hasLiveWork(session, builders.get(session.id)) ? 'ongoing' : session.status} />
              <SessionTitle session={session} className="pane-picker-name" />
              {session.worktreeBranch && <span className="muted small pane-picker-branch" title={session.worktreeBranch}>{session.worktreeBranch}</span>}
            </button>
          ))}
        </div>
      ) : (
        <p className="muted small">Every other session is already on screen.</p>
      )}
      <div className="row gap8">
        <Button size="sm" icon="plus" onClick={() => void useStore.getState().startNewSession().catch(toastError)}>
          New session
        </Button>
      </div>
    </div>
  );
}

/**
 * Drag handle between two panes. Like the sidebar's Resizer it paints straight onto the panes while
 * dragging and commits the shares to the store on release, so a drag costs no React renders.
 */
function PaneDivider({ layout, index, container }: { layout: PaneLayout; index: number; container: React.RefObject<HTMLDivElement | null> }) {
  const [dragging, setDragging] = useState(false);
  const horizontal = layout.orientation === 'horizontal';
  const sizes = layout.sizes;

  /** New shares for the two panes either side of this divider, the pair's total kept. */
  const pairAt = (fraction: number, totalPx: number): number[] => {
    const before = sizes.slice(0, index - 1).reduce((a, b) => a + b, 0);
    const pair = sizes[index - 1]! + sizes[index]!;
    const min = Math.min(pair / 2, MIN_PANE_PX[layout.orientation] / Math.max(1, totalPx));
    const a = Math.min(pair - min, Math.max(min, fraction - before));
    const next = [...sizes];
    next[index - 1] = a;
    next[index] = pair - a;
    return next;
  };
  const paint = (next: number[]) => {
    const panes = container.current?.querySelectorAll<HTMLElement>(':scope > .pane');
    panes?.forEach((el, i) => (el.style.flexGrow = String(grow(next[i] ?? 1))));
  };

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = container.current;
    if (e.button !== 0 || !el) return;
    e.preventDefault();
    const rect = el.getBoundingClientRect();
    const total = horizontal ? rect.width : rect.height;
    if (!total) return;
    let next = sizes;
    setDragging(true);
    document.body.classList.add(horizontal ? 'resizing' : 'resizing-row');
    const move = (ev: PointerEvent) => {
      next = pairAt(((horizontal ? ev.clientX - rect.left : ev.clientY - rect.top) / total), total);
      paint(next);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing', 'resizing-row');
      setDragging(false);
      useStore.getState().resizePanes(next);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const el = container.current;
    const total = el ? (horizontal ? el.clientWidth : el.clientHeight) : 0;
    const step = e.shiftKey ? 0.08 : 0.02;
    const at = sizes.slice(0, index).reduce((a, b) => a + b, 0);
    const back = horizontal ? 'ArrowLeft' : 'ArrowUp';
    const forward = horizontal ? 'ArrowRight' : 'ArrowDown';
    if (e.key === back) useStore.getState().resizePanes(pairAt(at - step, total));
    else if (e.key === forward) useStore.getState().resizePanes(pairAt(at + step, total));
    else if (e.key === 'Home' || e.key === 'Enter') useStore.getState().resizePanes(sizes.map(() => 1));
    else return;
    e.preventDefault();
  };

  return (
    <div
      className={`pane-divider ${dragging ? 'dragging' : ''}`}
      onPointerDown={onPointerDown}
      onDoubleClick={() => useStore.getState().resizePanes(sizes.map(() => 1))}
      onKeyDown={onKeyDown}
      role="separator"
      aria-orientation={horizontal ? 'vertical' : 'horizontal'}
      aria-label="Resize panes"
      aria-valuenow={Math.round((sizes.slice(0, index).reduce((a, b) => a + b, 0)) * 100)}
      aria-valuemin={0}
      aria-valuemax={100}
      tabIndex={0}
      title="Drag to resize · double-click to share evenly"
    />
  );
}
