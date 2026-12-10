/** Top-level layout: sidebar, transcript, composer and the right-hand panel. */
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { canInvoke, invoke } from './api';
import { updateBotsPreview, useBotsEnabled } from './bots-preview';
import { useActiveSession, useStore, toastError } from './store';
import type { NotificationBannerPayload } from '@shared/notification-banners';
import { RightPanel } from './components/RightPanel';
import { nextFolderTarget, nextSessionTarget, sidebarNavModel, sidebarViewOf, Sidebar } from './components/Sidebar';
import { SessionPanes } from './components/SessionPanes';
import { TitleBar } from './components/TitleBar';
import { Button, ConfirmHost, Icon, Spinner } from './components/ui';
import { Welcome } from './components/Welcome';
import { ContextMenuHost } from './components/ContextMenu';
import { handleCustomShortcut } from './shortcuts';
import { createTerminal } from './terminal/actions';
import { applyTheme, applyTypography, applyUiMode } from './theme';
import { useReportDesktopFocus, useSessionViewing } from './desktop-focus';
import { activeComposer } from './panes';
import { GitPanelCache } from './git-panel-cache';
import { canHousekeepHere, HOUSEKEEP_OPEN, type HousekeepOpenOptions } from './housekeep';
import { clearRequestedSettingsSection } from './settings-nav';
import { takeRequestedHarnessRow } from './components/setup/harness-row-request';

const AnalyticsDashboard = lazy(() => import('./components/AnalyticsDashboard').then(({ AnalyticsDashboard }) => ({ default: AnalyticsDashboard })));
const BotsView = lazy(() => import('./components/bots/BotsView').then(({ BotsView }) => ({ default: BotsView })));
const CommandPalette = lazy(() => import('./components/CommandPalette').then(({ CommandPalette }) => ({ default: CommandPalette })));
const McpView = lazy(() => import('./components/McpView').then(({ McpView }) => ({ default: McpView })));
const OnboardingWizard = lazy(() => import('./components/OnboardingWizard').then(({ OnboardingWizard }) => ({ default: OnboardingWizard })));
const SearchModal = lazy(() => import('./components/SearchModal').then(({ SearchModal }) => ({ default: SearchModal })));
const SettingsView = lazy(() => import('./components/SettingsView').then(({ SettingsView }) => ({ default: SettingsView })));
const SkillsView = lazy(() => import('./components/SkillsView').then(({ SkillsView }) => ({ default: SkillsView })));
// Overlays the shell does not need until something opens them.
const NewSessionDialog = lazy(() => import('./components/NewSessionDialog').then(({ NewSessionDialog }) => ({ default: NewSessionDialog })));
const HousekeepDialog = lazy(() => import('./components/HousekeepDialog').then(({ HousekeepDialog }) => ({ default: HousekeepDialog })));
const Vesta = lazy(() => import('./components/Vesta').then(({ Vesta }) => ({ default: Vesta })));
const SkillPackNotice = lazy(() => import('./components/SkillPackControls').then(({ SkillPackNotice }) => ({ default: SkillPackNotice })));
const FilePreviewPane = lazy(() => import('./components/FilePreviewPane').then(({ FilePreviewPane }) => ({ default: FilePreviewPane })));

export function App() {
  const [gitPanelCache] = useState(() => new GitPanelCache());
  const [housekeepOpen, setHousekeepOpen] = useState<HousekeepOpenOptions | null>(null);
  useEffect(() => {
    if (!canHousekeepHere()) return;
    const open = (event: WindowEventMap[typeof HOUSEKEEP_OPEN]) => setHousekeepOpen(event.detail);
    window.addEventListener(HOUSEKEEP_OPEN, open);
    return () => window.removeEventListener(HOUSEKEEP_OPEN, open);
  }, []);
  const booted = useStore((s) => s.booted);
  const botsEnabled = useBotsEnabled();
  const bootError = useStore((s) => s.bootError);
  const boot = useStore((s) => s.boot);
  const settings = useStore((s) => s.settings);
  const view = useStore((s) => s.view);
  useEffect(() => {
    // Leaving before the deferred Settings module mounts abandons its pending deep link.
    if (view === 'settings') {
      return () => {
        clearRequestedSettingsSection();
        takeRequestedHarnessRow();
      };
    }
    return undefined;
  }, [view]);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const panelOpen = useStore((s) => s.panelOpen);
  // Zen's pins (pins.ts); the classes mean nothing to the Standard layout.
  const pins = useStore((s) => s.pins);
  const newSessionOpen = useStore((s) => s.newSessionOpen);
  const onboardingOpen = useStore((s) => s.onboardingOpen);
  const onboardingDismissed = useStore((s) => s.onboardingDismissed);
  const onboardingHarness = useStore((s) => s.onboardingHarness);
  const paletteOpen = useStore((s) => s.paletteOpen);
  const searchOpen = useStore((s) => s.searchOpen);
  const session = useActiveSession();
  // An empty active split still needs a right edge for a preview from the other pane.
  const previewSession = useStore((s) => session ? undefined : s.sessions.find((x) => x.id === s.layout.filePreview?.sessionId));
  const panelSession = session ?? previewSession;
  const hasFilePreview = useStore((s) => !!s.layout.filePreview);
  const showPanel = (panelOpen || hasFilePreview) && !!panelSession && view === 'chat';
  const previewOnly = showPanel && !panelOpen;
  // Tell main which session this window is on and which sessions are on screen.
  useReportDesktopFocus();
  useSessionViewing();

  useEffect(() => {
    void boot();
  }, [boot]);

  useEffect(() => {
    if (booted) void updateBotsPreview();
  }, [booted]);

  useEffect(() => {
    if (!booted || !canInvoke('harness:checkUpdates')) return;
    const check = () => void useStore.getState().checkHarnessUpdates(true);
    // Let startup and its availability probes take priority. Never install from this timer.
    const initial = setTimeout(check, 10_000);
    const repeat = setInterval(check, 24 * 60 * 60 * 1000);
    return () => { clearTimeout(initial); clearInterval(repeat); };
  }, [booted]);

  useEffect(() => {
    if (!botsEnabled) useStore.getState().removeViewFromHistory('bots');
  }, [view, botsEnabled]);

  useEffect(() => {
    applyTheme(settings?.theme ?? 'system', settings?.palette);
  }, [settings?.theme, settings?.palette]);

  useEffect(() => {
    applyTypography(settings?.typography);
  }, [settings?.typography]);

  useEffect(() => {
    applyUiMode(settings?.uiMode);
  }, [settings?.uiMode]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const st = useStore.getState();
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.altKey && e.key.toLowerCase() === 'n') {
        // Ctrl+Alt+N: folder-picker flow (native picker, then the full new-session dialog).
        e.preventDefault();
        void st.startNewSession();
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'n') {
        // Ctrl+Shift+N: the per-folder New session button for the session you are on, so the folder
        // is already decided and no native picker opens. With no session there is no folder to seed,
        // and it falls back to the folder picker.
        e.preventDefault();
        void st.startNewSession(st.sessions.find((x) => x.id === st.activeId)?.config.projectRoot);
      } else if (mod && e.key.toLowerCase() === 'n') {
        // Ctrl+N uses the same folder-picker flow as Ctrl+Alt+N.
        e.preventDefault();
        void st.startNewSession();
      } else if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        st.openPalette(!st.paletteOpen);
      } else if (mod && e.shiftKey && e.key.toLowerCase() === 'f') {
        // Ctrl+Shift+F: deep session search (titles, goals, transcript contents).
        e.preventDefault();
        st.openSearch(true);
      } else if (mod && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        st.toggleSidebar();
      } else if (mod && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        st.togglePanel();
      } else if ((e.altKey && e.key === 'ArrowLeft') || (mod && e.key === '[')) {
        e.preventDefault();
        void st.navBack();
      } else if ((e.altKey && e.key === 'ArrowRight') || (mod && e.key === ']')) {
        e.preventDefault();
        void st.navForward();
      } else if (mod && e.key === ',') {
        e.preventDefault();
        st.setView(st.view === 'settings' ? 'chat' : 'settings');
      } else if (mod && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        // Ctrl+Arrow walks session rows; Ctrl+Shift+Arrow jumps to the first session of the
        // folder below/above — both work no matter where focus is (terminal, composer, sidebar).
        e.preventDefault();
        const down = e.key === 'ArrowDown';
        const model = sidebarNavModel(st.sessions, st.settings);
        const target = e.shiftKey ? nextFolderTarget(model, st.activeId, down) : nextSessionTarget(model, st.activeId, down);
        if (target) {
          // A collapsed folder hides the row only in the folder view; the Recent view lists it anyway.
          const collapsed = sidebarViewOf(st.settings) === 'folders' ? st.settings?.collapsedFolders ?? [] : [];
          if (collapsed.includes(target.root)) void invoke('settings:update', { collapsedFolders: collapsed.filter((r) => r !== target.root) });
          void st.setActive(target.sessionId).catch(toastError);
          // The sidebar row may not be in view (long list, or folder just expanded above).
          requestAnimationFrame(() => document.querySelector(`[data-session-id="${CSS.escape(target.sessionId)}"]`)?.scrollIntoView({ block: 'nearest' }));
        }
      } else if (mod && /^[1-9]$/.test(e.key)) {
        const list = st.sessions.filter((s) => !s.archived);
        const target = list[Number(e.key) - 1];
        if (target) {
          e.preventDefault();
          void st.setActive(target.id).catch(toastError);
        }
      } else if (mod && e.code === 'Backslash' && st.view === 'chat' && st.activeId) {
        // Ctrl+\ splits the conversation right, Ctrl+Shift+\ down (VS Code's editor split).
        e.preventDefault();
        st.splitPane(e.shiftKey ? 'vertical' : 'horizontal');
      } else if (mod && e.code === 'Backquote' && st.activeId && st.view === 'chat') {
        // Ctrl+` toggles focus between the terminal and the composer; Ctrl+Shift+` opens a new terminal.
        e.preventDefault();
        if (e.shiftKey) void createTerminal(st.activeId);
        else if (st.panelOpen && st.panelTab === 'terminal' && document.activeElement?.closest('.term-view')) activeComposer()?.focus();
        else {
          st.setPanelTab('terminal');
          st.focusTerminal();
        }
      } else if (handleCustomShortcut(e)) {
        // A custom shortcut bound in Settings → Shortcuts consumed the key; the fixed
        // shortcuts above keep priority.
      } else if (e.key === 'Escape' && !st.newSessionOpen && !st.paletteOpen && !st.searchOpen) {
        // Escape interrupts the agent only when nothing else would consume it: no open menu, dialog or
        // popover, and focus is on the page body, the banner hand-off, or an empty composer.
        if (document.querySelector('.dropdown-menu, .modal, .popover, .activity-tray, .session-rename, .find-bar')) return;
        const el = document.activeElement as HTMLElement | null;
        const onBody = !el || el === document.body;
        const onEmptyComposer = el?.tagName === 'TEXTAREA' && el.closest('.composer') !== null && !(el as HTMLTextAreaElement).value;
        const onBannerHandoff = el?.matches('main.main[tabindex="-1"]');
        if (!onBody && !onEmptyComposer && !onBannerHandoff) return;
        // A freshly split pane is empty and holds focus, so `activeId` is null. The turn still
        // running in the other pane has to stay interruptible from the keyboard.
        const targetId = st.activeId ?? st.layout.panes.find((p) => p.sessionId)?.sessionId;
        if (!targetId) return;
        const s = st.sessions.find((x) => x.id === targetId);
        if (s && (s.status === 'running' || s.status === 'awaiting')) void invoke('sessions:interrupt', { id: s.id });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (bootError) {
    return (
      <div className="shell">
        <TitleBar />
        <div className="boot boot-error" role="alert">
          <div className="boot-error-copy">
            <Icon name="alert" size={24} />
            <strong>Could not load Vocs Code</strong>
            <span className="boot-error-detail">{bootError}</span>
          </div>
          <Button variant="primary" icon="refresh" onClick={() => void boot()}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  if (!booted || !settings) {
    return (
      <div className="shell">
        <TitleBar />
        <div className="boot">
          <Spinner size={20} /> Loading Vocs Code…
        </div>
      </div>
    );
  }

  return (
    <div className="shell">
      <TitleBar />
      <div className={`app ${sidebarOpen ? '' : 'no-sidebar'} ${showPanel && panelOpen ? '' : 'no-panel'} ${previewOnly ? 'panel-preview-only' : ''} ${pins.left ? 'pin-left' : ''} ${pins.right ? 'pin-right' : ''}`} style={{ ['--sidebar' as string]: `${settings.sidebarWidth}px`, ['--panel' as string]: `${settings.panelWidth}px`, ['--panel-split' as string]: `${Math.min(0.8, Math.max(0.2, settings.panelSplit ?? 0.62))}` }}>
        {sidebarOpen && <div className="sidebar-backdrop" onClick={toggleSidebar} />}
        {sidebarOpen && <Sidebar />}
        <main className="main">
          {view === 'settings' || view === 'analytics' || view === 'skills' || view === 'mcp' ? (
            <Suspense key={view} fallback={<div className="pad row gap8" role="status"><Spinner /> Loading view…</div>}>
              {view === 'settings' ? <SettingsView /> : view === 'analytics' ? <AnalyticsDashboard /> : view === 'skills' ? <SkillsView /> : <McpView />}
            </Suspense>
          ) : view !== 'bots' || !botsEnabled ? (
            <SessionPanes empty={<Welcome />} />
          ) : null}
          {botsEnabled && <Suspense fallback={null}><BotsView visible={view === 'bots'} /></Suspense>}
        </main>
        {showPanel && <RightPanel session={panelSession} gitPanelCache={gitPanelCache} />}
        <Suspense fallback={null}><FilePreviewPane visible={showPanel} /></Suspense>
      </div>
      {newSessionOpen && <Suspense fallback={null}><NewSessionDialog /></Suspense>}
      {(onboardingOpen || (!settings.onboardingDone && !onboardingDismissed)) && (
        <Suspense fallback={null}>
          <OnboardingWizard initialHarness={onboardingHarness ?? undefined} onClose={() => useStore.getState().dismissOnboarding()} />
        </Suspense>
      )}
      {paletteOpen && <Suspense fallback={null}><CommandPalette /></Suspense>}
      {searchOpen && <Suspense fallback={null}><SearchModal /></Suspense>}
      {housekeepOpen && (
        <Suspense fallback={null}>
          <HousekeepDialog key={housekeepOpen.recentDaysOverride ?? 'configured'} {...housekeepOpen} onClose={() => setHousekeepOpen(null)} />
        </Suspense>
      )}
      <ConfirmHost />
      <ContextMenuHost />
      <Suspense fallback={null}>
        {settings.onboardingDone && <Vesta />}
        {settings.onboardingDone && <SkillPackNotice />}
      </Suspense>
      <Toasts />
    </div>
  );
}

/** Separate announcement stacks share the bottom edge without covering each other. */
export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="toast-area">
      <div className="notification-banners">
        <section aria-label="In-app notifications" aria-live="polite" aria-atomic="false">
          {toasts.map((t) => t.banner && t.banner.event !== 'turnFailed' && <NotificationBanner key={t.id} id={t.id} banner={t.banner} />)}
        </section>
        {/* Failed turns announce as alerts, outside the polite region. */}
        <div>
          {toasts.map((t) => t.banner?.event === 'turnFailed' && <NotificationBanner key={t.id} id={t.id} banner={t.banner} />)}
        </div>
      </div>
      <div className="toasts" role="status" aria-live="polite" aria-atomic="false">
        {toasts.map((t) => !t.banner && (
          <div
            key={t.id}
            className={`toast toast-${t.kind}`}
            role={t.kind === 'error' ? 'alert' : 'status'}
            onClick={() => useStore.getState().dismissToast(t.id)}
          >
            <Icon name={t.kind === 'error' ? 'alert' : t.kind === 'success' ? 'check' : 'info'} size={14} /> <span>{t.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function NotificationBanner({ id, banner }: { id: string; banner: NotificationBannerPayload }) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const card = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const dismiss = useStore((s) => s.dismissToast);
  const failed = banner.event === 'turnFailed';
  useEffect(() => {
    if (hovered || focused) return;
    // Give the user a fresh display interval once both hover and focus leave the card.
    const timer = setTimeout(() => dismiss(id), banner.event === 'turnCompleted' ? 6000 : 10000);
    return () => clearTimeout(timer);
  }, [hovered, focused, dismiss, id, banner.event]);

  const moveFocus = (opening: boolean) => {
    if (!card.current?.contains(document.activeElement)) return;
    // Opening switches views, so the previous control may be unmounted. The main landmark stays.
    if (!opening && previousFocus.current?.isConnected) previousFocus.current.focus({ preventScroll: true });
    if (!card.current.contains(document.activeElement)) return;
    const main = document.querySelector<HTMLElement>('main.main');
    if (!main) return;
    // Don't turn ordinary clicks on the transcript or Welcome into a focus target.
    const release = () => {
      if (document.activeElement === main) return;
      main.removeAttribute('tabindex');
      main.removeEventListener('blur', release);
    };
    main.tabIndex = -1;
    main.focus({ preventScroll: true });
    if (document.activeElement === main) main.addEventListener('blur', release);
    else release();
  };

  return (
    <div ref={card} className="notification-banner" data-event={banner.event} role={failed ? 'alert' : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={(e) => {
        if (focused || e.currentTarget.contains(e.relatedTarget)) return;
        previousFocus.current = e.relatedTarget instanceof HTMLElement ? e.relatedTarget : null;
        setFocused(true);
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget)) return;
        // Window blur has no related target and leaves the focused button in this card.
        if (e.relatedTarget === null && e.currentTarget.contains(document.activeElement)) return;
        setFocused(false);
      }}>
      <button type="button" className="notification-banner-body" onClick={() => {
        moveFocus(true);
        useStore.getState().openNotificationBanner(id);
      }}>
        <Icon name="bell" size={14} />
        <span><strong>{banner.title}</strong>{banner.body}</span>
      </button>
      <button type="button" className="icon-btn" aria-label="Dismiss notification" onClick={() => {
        moveFocus(false);
        dismiss(id);
      }}>
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}
