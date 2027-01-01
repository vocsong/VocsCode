/**
 * Split view through the real App: two sessions on screen at once, each in its own pane with its own
 * transcript and composer, the active pane deciding what the global panels show, and closing a pane
 * leaving its session alone.
 */
/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Bot, BotJob } from '../src/shared/bots';
import type { AppSettings, SessionMeta, TranscriptItem } from '../src/shared/types';

const { invoke, host } = vi.hoisted(() => ({ invoke: vi.fn(), host: { mac: false } }));
vi.mock('../src/renderer/src/api', () => ({ invoke, on: vi.fn(), get isMac() { return host.mac; }, platform: 'win32', modKey: 'Ctrl', canInvoke: () => true }));
vi.mock('../src/renderer/src/terminal/host', () => ({ createTerminal: vi.fn().mockResolvedValue(null) }));

import { App } from '../src/renderer/src/App';
import { useStore } from '../src/renderer/src/store';
import { useBots } from '../src/renderer/src/store/bots';
import { singlePaneLayout } from '../src/renderer/src/panes';

const settings = {
  theme: 'dark',
  defaultHarness: 'pi',
  defaultPermissionMode: 'ask',
  defaultModelByHarness: {},
  favoriteModels: [],
  acpAgents: [],
  providers: [],
  mcpServers: [],
  modelOverrides: {},
  binaries: {},
  recentProjects: [],
  folders: [],
  folderStyles: {},
  customLabels: [],
  collapsedFolders: [],
  customShortcuts: {},
  sidebarWidth: 260,
  panelWidth: 380,
  panelSplit: 0.62,
  goalDefaults: { autoContinue: true, maxIterations: 25 },
  terminal: {},
  onboardingDone: true,
  agent: { enabled: false }
} as unknown as AppSettings;

const session = (id: string, title: string, cwd: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  title,
  createdAt: 1_000,
  updatedAt: 1_000,
  config: { harness: 'pi', projectRoot: '/repo', permissionMode: 'ask' } as SessionMeta['config'],
  cwd,
  status: 'idle',
  harnessRef: {},
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 },
  ...patch
});

const A = session('s_a', 'Architecture', '/worktrees/architecture', { worktreeBranch: 'feature/architecture' });
const B = session('s_b', 'Tests', '/worktrees/tests', { worktreeBranch: 'feature/tests', config: { harness: 'codex', projectRoot: '/repo', permissionMode: 'ask' } as SessionMeta['config'] });
const user = (id: string, text: string): TranscriptItem => ({ id, kind: 'user', ts: 1, text });

const panes = () => [...document.querySelectorAll<HTMLElement>('[data-testid="session-pane"]')];
const paneText = (i: number) => panes()[i]?.querySelector('.transcript')?.textContent ?? '';
const sidebarRow = (id: string) => document.querySelector<HTMLElement>(`.session-row[data-session-id="${id}"]`)!;

/** jsdom has no DataTransfer; this is the subset a sidebar drag uses. */
function dataTransfer() {
  const data: Record<string, string> = {};
  return { types: [] as string[], dropEffect: 'none', effectAllowed: 'all', setData(k: string, v: string) { data[k] = v; this.types.push(k); }, getData: (k: string) => data[k] ?? '' };
}

/** jsdom has no DragEvent, so the pointer position is set on the event by hand. */
function drag(type: 'dragOver' | 'drop', el: HTMLElement, dt: ReturnType<typeof dataTransfer>, clientX: number, clientY: number) {
  const ev = createEvent[type](el, { dataTransfer: dt });
  Object.defineProperty(ev, 'clientX', { value: clientX });
  Object.defineProperty(ev, 'clientY', { value: clientY });
  fireEvent(el, ev);
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  (window as unknown as { matchMedia: unknown }).matchMedia = () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined });
  invoke.mockReset();
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'harness:models') return { models: [] };
    if (channel === 'git:summary') return null;
    return {};
  });
  useStore.setState({
    booted: true,
    bootError: null,
    settings,
    sessions: [A, B],
    transcripts: { s_a: [user('u_a', 'alpha question')], s_b: [user('u_b', 'beta question')] },
    loaded: { s_a: true, s_b: true },
    activeId: 's_a',
    layout: singlePaneLayout('s_a'),
    view: 'chat',
    sidebarOpen: true,
    panelOpen: false,
    panelTab: 'changes',
    composerInsert: null,
    toasts: [],
    history: [],
    historyIndex: -1
  } as never);
});

afterEach(async () => {
  await act(async () => { cleanup(); });
  vi.unstubAllGlobals();
});

async function splitWithB() {
  fireEvent.click(document.querySelector('[aria-label="Split right"]')!);
  await waitFor(() => expect(panes()).toHaveLength(2));
  fireEvent.click(sidebarRow('s_b'));
  await waitFor(() => expect(paneText(1)).toContain('beta question'));
}

it('keeps PR checks and merge readiness separate and scoped to their own pane', async () => {
  const url = 'https://github.com/example/project/pull/42';
  const pr = { url, number: 42, checks: 'running', merge: 'blocked' } as const;
  const update = (pullRequest: NonNullable<SessionMeta['pullRequest']>, archived = false) => {
    act(() => useStore.getState().setSessions([{ ...A, pullRequest, archived }, B]));
  };
  render(<App />);
  await splitWithB();
  const [alphaPane, betaPane] = panes();
  const alpha = within(alphaPane!);
  const beta = within(betaPane!);
  const transcript = alphaPane?.querySelector('.transcript');
  const message = alpha.getByText('alpha question');
  const status = () => alpha.getByRole('status', { name: 'Pull request status' });
  const github = 'Open PR #42 on GitHub';
  expect(alpha.queryByRole('button', { name: github })).toBeNull();

  update(pr);
  const live = status();
  expect(live.getAttribute('aria-live')).toBe('polite');
  expect(within(live).getByText('Checks running')).toBeTruthy();
  expect(within(live).getByText('Blocked')).toBeTruthy();
  expect(beta.queryByRole('status', { name: 'Pull request status' })).toBeNull();
  expect(alphaPane?.querySelector('.header .pull-request-status')).toBeNull();
  const stack = live.closest('.transcript > .ongoing-stack');
  expect(stack, 'PR status belongs in the transcript activity stack even without other activity').not.toBeNull();
  expect(stack?.parentElement).toBe(transcript);
  expect(stack?.children).toHaveLength(1);
  expect(stack?.firstElementChild?.classList.contains('ongoing-strip')).toBe(true);
  expect(alphaPane?.querySelector('.composer .pull-request-status')).toBeNull();

  update({ ...pr, checks: 'passed' });
  expect(status()).toBe(live);
  expect(within(live).getByText('Checks passed')).toBeTruthy();
  expect(within(live).getByText('Blocked')).toBeTruthy();
  update({ ...pr, checks: 'passed', merge: 'ready' });
  expect(within(live).getByText('Ready to merge')).toBeTruthy();
  update({ ...pr, checks: 'failed', merge: 'unknown' });
  expect(within(live).getByText('Checks failed')).toBeTruthy();
  expect(within(live).getByText('Readiness unknown')).toBeTruthy();
  update({ ...pr, checks: 'none' });
  expect(within(live).getByText('No checks reported')).toBeTruthy();
  update({ ...pr, checks: 'unknown' });
  expect(within(live).getByText('Checks unavailable')).toBeTruthy();
  expect(alpha.getByText('alpha question')).toBe(message);

  await act(async () => { fireEvent.click(alpha.getByRole('button', { name: github })); });
  expect(invoke.mock.calls.filter(([channel]) => channel === 'app:openExternal')).toEqual([['app:openExternal', { url }]]);
  update({ ...pr, url: 'https://github.com.example/project/pull/42' });
  expect(alpha.queryByRole('button', { name: github })).toBeNull();
  update(pr, true);
  await act(async () => { await useStore.getState().setActive(A.id); });
  expect(alpha.getByText('alpha question')).toBe(message);
  expect(screen.queryByRole('status', { name: 'Pull request status' })).toBeNull();
});

it('renders former Lead and Builder sessions as ordinary sessions', async () => {
  const lead = { ...A, mission: { missionId: 'm_old', role: 'lead', state: 'ended' } } as const;
  const builder = { ...B, mission: { missionId: 'm_old', role: 'builder', leadId: A.id, builderIndex: 1 } } as const;
  useStore.setState({ sessions: [lead, builder] });
  render(<App />);

  for (const { id, title } of [lead, builder]) {
    const row = sidebarRow(id);
    expect(row.textContent).toContain(title);
    expect(row.querySelector('.session-mission, .mission-dot')).toBeNull();
    expect(row.hasAttribute('data-mission-role')).toBe(false);
    fireEvent.click(row);
    await waitFor(() => expect(useStore.getState().activeId).toBe(id));
    expect(paneText(0)).toContain(id === A.id ? 'alpha question' : 'beta question');
    expect(screen.queryByRole('region', { name: 'Mission' })).toBeNull();
    expect(panes()[0]?.querySelector('textarea')?.disabled).toBe(false);
  }
});

describe('split view, empty pane holding focus', () => {
  it('leaves Back returning to the previous session rather than blanking the active pane', async () => {
    render(<App />);
    fireEvent.click(document.querySelector('[aria-label="Split right"]')!);
    await waitFor(() => expect(panes()).toHaveLength(2));
    // Focus the loaded pane, then the empty one: that second hop is what recorded `sessionId: null`.
    fireEvent.pointerDown(panes()[0]!);
    await waitFor(() => expect(useStore.getState().activeId).toBe('s_a'));
    fireEvent.pointerDown(panes()[1]!);
    await waitFor(() => expect(useStore.getState().activeId).toBeNull());
    // Fill the pane, so the empty step is now behind the reader in the trail.
    fireEvent.click(sidebarRow('s_b'));
    await waitFor(() => expect(useStore.getState().activeId).toBe('s_b'));

    await act(async () => { await useStore.getState().navBack(); });
    // Without the guard the empty pane was a destination, so Back replayed setActive(null) and
    // blanked the active pane back to the picker instead of reaching A.
    expect(useStore.getState().activeId).toBe('s_a');
    expect(useStore.getState().layout.panes.every((p) => p.sessionId)).toBe(true);
  });

  it('still interrupts the turn running in the other pane when Escape is pressed', async () => {
    useStore.setState({ sessions: [{ ...A, status: 'running' }, B] } as never);
    render(<App />);
    fireEvent.click(document.querySelector('[aria-label="Split right"]')!);
    await waitFor(() => expect(panes()).toHaveLength(2));
    expect(useStore.getState().activeId).toBeNull();

    invoke.mockClear();
    fireEvent.keyDown(window, { key: 'Escape' });
    // activeId is null while the fresh pane holds focus; the running session must stay reachable.
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:interrupt', { id: 's_a' }));
  });
});

describe('file reveals with session panes', () => {
  const reply = (id: string, text: string): TranscriptItem => ({ id, kind: 'assistant', ts: 2, text });

  beforeEach(() => {
    useStore.setState({
      transcripts: { s_a: [user('u_a', 'alpha question'), reply('r_a', 'The layout lives in `src/arch.ts:3`.')], s_b: [user('u_b', 'beta question')] },
      panelFocus: 'bottom',
      panelPeek: false
    });
    invoke.mockImplementation(async (channel: string, request: { path?: string }) => {
      if (channel === 'harness:models') return { models: [] };
      if (channel === 'git:summary') return null;
      if (channel === 'fs:list') return [];
      if (channel === 'fs:resolve') return { status: 'resolved', path: request.path };
      if (channel === 'fs:read') return { content: 'export const arch = 1;\nexport const layout = 2;\nexport const third = 3;\n', truncated: false };
      return {};
    });
  });

  it('reveals a clicked file in Files without reflowing the session panes', async () => {
    render(<App />);
    const before = useStore.getState().layout;
    const [pane] = panes();
    const composer = pane!.querySelector('.composer textarea');
    fireEvent.click(await waitFor(() => pane!.querySelector<HTMLElement>('.file-ref')!));

    const state = useStore.getState();
    expect(state.layout.panes).toBe(before.panes);
    expect(state.layout.sizes).toBe(before.sizes);
    expect(state.layout.orientation).toBe(before.orientation);
    expect(state.layout.activePaneId).toBe(before.activePaneId);
    expect(state.layout.filePreview).toMatchObject({ sessionId: 's_a', path: 'src/arch.ts', line: 3 });
    expect(state).toMatchObject({ activeId: 's_a', panelOpen: false, panelTab: 'files', panelFocus: 'top', panelPeek: true, view: 'chat' });
    expect(document.querySelector('.app.no-panel.panel-preview-only')).not.toBeNull();
    expect(panes()).toEqual([pane]);
    expect(pane!.querySelector('.composer textarea')).toBe(composer);
    expect(pane!.classList.contains('active')).toBe(true);
    expect(document.querySelector('.pane-divider')).toBeNull();
    expect(pane!.querySelector('[aria-label="Close pane"]')).toBeNull();
    expect(pane!.querySelector('[aria-label="Split right"]')).not.toBeNull();

    act(() => useStore.getState().closeFilePreview());
    expect(useStore.getState().layout).toEqual(before);
    expect(panes()).toEqual([pane]);
  });

  it('dismisses the file preview when the panel is toggled or explicitly closed', async () => {
    render(<App />);
    const link = await waitFor(() => panes()[0]!.querySelector<HTMLElement>('.file-ref')!);
    fireEvent.click(link);
    expect(screen.getByTestId('file-pane')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true });
    expect(screen.queryByTestId('file-pane')).toBeNull();
    expect(useStore.getState().panelOpen).toBe(false);

    fireEvent.click(link);
    expect(screen.getByTestId('file-pane')).toBeTruthy();
    act(() => useStore.getState().togglePanel(false));
    expect(screen.queryByTestId('file-pane')).toBeNull();
    expect(useStore.getState().panelOpen).toBe(false);
  });

  it('closes the preview when its session leaves the pane', async () => {
    render(<App />);
    fireEvent.click(await waitFor(() => panes()[0]!.querySelector<HTMLElement>('.file-ref')!));
    expect(useStore.getState().layout.filePreview?.sessionId).toBe('s_a');
    fireEvent.click(sidebarRow('s_b'));
    await waitFor(() => expect(paneText(0)).toContain('beta question'));
    expect(useStore.getState().layout.filePreview).toBeUndefined();
    expect(panes()).toHaveLength(1);
  });
});

it('interrupts the running turn after opening its in-app banner', async () => {
  useStore.setState({
    sessions: [{ ...A, status: 'running' }, B],
    toasts: [{ id: 'approval', kind: 'info', text: '', banner: { sessionId: A.id, title: A.title, body: 'Approval needed', event: 'approval' } }]
  });
  render(<App />);
  const banner = screen.getByRole('button', { name: /Architecture.*Approval needed/ });
  act(() => banner.focus());
  await act(async () => { fireEvent.click(banner); });
  expect(screen.queryByText('Approval needed')).toBeNull();

  invoke.mockClear();
  fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
  expect(invoke, 'Escape after opening the banner interrupts the running turn').toHaveBeenCalledWith('sessions:interrupt', { id: A.id });
});

describe('Escape with the activity tray open', () => {
  it('closes a hover-opened tray without interrupting the running turn', async () => {
    useStore.setState({ sessions: [{ ...A, status: 'running' }, B] } as never);
    render(<App />);
    fireEvent.mouseEnter(document.querySelector('[data-testid="activity-trigger"]')!.parentElement!);
    await waitFor(() => expect(document.querySelector('[data-testid="activity-tray"]')).not.toBeNull());
    (document.activeElement as HTMLElement | null)?.blur();

    invoke.mockClear();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(document.querySelector('[data-testid="activity-tray"]')).toBeNull();
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(invoke).not.toHaveBeenCalledWith('sessions:interrupt', expect.anything());
  });
});

describe('split view', () => {
  it('renders exactly one pane with no split chrome until the user splits', () => {
    render(<App />);
    expect(panes()).toHaveLength(1);
    expect(document.querySelector('.panes.split')).toBeNull();
    expect(document.querySelector('[aria-label="Close pane"]')).toBeNull();
    expect(document.querySelector('.pane-divider')).toBeNull();
    expect(paneText(0)).toContain('alpha question');
  });

  it('splits right, keeps the original session, and opens the sidebar pick in the new active pane', async () => {
    render(<App />);
    const original = panes()[0]!.querySelector('.transcript');
    fireEvent.click(document.querySelector('[aria-label="Split right"]')!);
    await waitFor(() => expect(panes()).toHaveLength(2));
    // The new pane waits for a choice; the first pane is the same mounted transcript as before.
    expect(panes()[1]!.textContent).toContain('Open a session in this pane');
    expect(panes()[1]!.textContent).toContain('repo | Tests');
    expect(panes()[0]!.querySelector('.transcript')).toBe(original);
    expect(useStore.getState().activeId).toBeNull();

    fireEvent.click(sidebarRow('s_b'));
    await waitFor(() => expect(paneText(1)).toContain('beta question'));
    expect(paneText(0)).toContain('alpha question');
    expect(paneText(0)).not.toContain('beta question');
    expect(useStore.getState().activeId).toBe('s_b');
    expect(panes()[1]!.classList.contains('active')).toBe(true);
    expect(document.querySelectorAll('.composer textarea')).toHaveLength(2);
    expect(document.querySelectorAll('.pane-divider')).toHaveLength(1);
  });

  it('makes a clicked pane active, and a sidebar click then replaces only that pane', async () => {
    render(<App />);
    await splitWithB();
    fireEvent.pointerDown(panes()[0]!.querySelector('.transcript')!);
    expect(useStore.getState().activeId).toBe('s_a');
    expect(panes()[0]!.classList.contains('active')).toBe(true);

    // Clicking a session already on screen focuses its pane instead of opening it twice.
    fireEvent.click(sidebarRow('s_b'));
    await waitFor(() => expect(useStore.getState().activeId).toBe('s_b'));
    expect(paneText(0)).toContain('alpha question');
    expect(paneText(1)).toContain('beta question');
  });

  it('streams into one pane without remounting or touching the other', async () => {
    render(<App />);
    await splitWithB();
    const left = panes()[0]!.querySelector('.transcript')!;
    act(() => {
      useStore.getState().applyEvent({ sessionId: 's_b', event: { type: 'item.upsert', item: { id: 'a_b', kind: 'assistant', ts: 2, text: 'tests are running' } } } as never);
    });
    await waitFor(() => expect(paneText(1)).toContain('tests are running'));
    expect(panes()[0]!.querySelector('.transcript')).toBe(left);
    expect(paneText(0)).not.toContain('tests are running');
  });

  it('keeps a pane scrolled back in history while new output arrives, and counts what it has not seen', async () => {
    render(<App />);
    await splitWithB();
    const [left, right] = panes().map((p) => p.querySelector<HTMLElement>('.transcript')!);
    for (const el of [left!, right!]) {
      Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 2000 });
      Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 500 });
    }
    // The reader scrolls the left pane up into history; the right pane keeps following.
    left!.scrollTop = 1500;
    fireEvent.scroll(left!);
    left!.scrollTop = 100;
    fireEvent.scroll(left!);
    await waitFor(() => expect(panes()[0]!.querySelector('.jump-bottom')?.textContent).toContain('Jump to latest'));
    act(() => {
      useStore.getState().applyEvent({ sessionId: 's_a', event: { type: 'item.upsert', item: { id: 'a_a1', kind: 'assistant', ts: 2, text: 'designing the state machine' } } } as never);
      useStore.getState().applyEvent({ sessionId: 's_a', event: { type: 'item.upsert', item: { id: 'a_a2', kind: 'assistant', ts: 3, text: 'second step' } } } as never);
      useStore.getState().applyEvent({ sessionId: 's_b', event: { type: 'item.upsert', item: { id: 'a_b', kind: 'assistant', ts: 2, text: 'running tests' } } } as never);
    });
    await waitFor(() => expect(panes()[0]!.querySelector('.jump-bottom')?.textContent).toContain('2 new'));
    expect(left!.scrollTop).toBe(100);
    expect(right!.scrollTop).toBe(2000);
    expect(panes()[1]!.querySelector('.jump-bottom')).toBeNull();

    fireEvent.click(panes()[0]!.querySelector('.jump-bottom')!);
    await waitFor(() => expect(panes()[0]!.querySelector('.jump-bottom')).toBeNull());
    expect(left!.scrollTop).toBe(2000);
  });

  it('does not count a page of earlier history as unseen arrivals', async () => {
    render(<App />);
    await splitWithB();
    const left = panes()[0]!.querySelector<HTMLElement>('.transcript')!;
    Object.defineProperty(left, 'scrollHeight', { configurable: true, get: () => 2000 });
    Object.defineProperty(left, 'clientHeight', { configurable: true, get: () => 500 });
    left.scrollTop = 1500;
    fireEvent.scroll(left);
    left.scrollTop = 100;
    fireEvent.scroll(left);
    await waitFor(() => expect(panes()[0]!.querySelector('.jump-bottom')?.textContent).toContain('Jump to latest'));
    // What `loadEarlier` does: a page of older items joins the front of the list. Nothing arrived.
    act(() => {
      useStore.setState((s) => ({
        transcripts: { ...s.transcripts, s_a: [user('old_1', 'older one'), user('old_2', 'older two'), ...(s.transcripts.s_a ?? [])] }
      }) as never);
    });
    await waitFor(() => expect(paneText(0)).toContain('older one'));
    expect(panes()[0]!.querySelector('.jump-bottom')?.textContent).not.toMatch(/\d+ new/);
  });

  it('sends what the user types to the pane it was typed in', async () => {
    render(<App />);
    await splitWithB();
    const [composerA] = [...document.querySelectorAll<HTMLTextAreaElement>('.composer textarea')];
    fireEvent.pointerDown(composerA!);
    fireEvent.change(composerA!, { target: { value: 'steer the architecture' } });
    fireEvent.keyDown(composerA!, { key: 'Enter' });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:send', expect.objectContaining({ id: 's_a' })));
    const sends = invoke.mock.calls.filter(([channel]) => channel === 'sessions:send');
    expect(sends).toHaveLength(1);
    expect(JSON.stringify(sends[0]![1])).toContain('steer the architecture');
    expect(useStore.getState().drafts.s_b ?? '').toBe('');
  });

  it('hands text inserted from elsewhere to the active pane only', async () => {
    render(<App />);
    await splitWithB();
    act(() => useStore.getState().insertIntoComposer('terminal output'));
    const [composerA, composerB] = [...document.querySelectorAll<HTMLTextAreaElement>('.composer textarea')];
    await waitFor(() => expect(composerB!.value).toBe('terminal output'));
    expect(composerA!.value).toBe('');
  });

  it('opens Find only in the active pane', async () => {
    render(<App />);
    await splitWithB();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    await waitFor(() => expect(panes()[1]!.querySelector('.find-bar')).not.toBeNull());
    expect(panes()[0]!.querySelector('.find-bar')).toBeNull();
  });

  it('points the global panels at the active pane’s worktree', async () => {
    render(<App />);
    await splitWithB();
    act(() => useStore.getState().togglePanel(true));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('git:diff', expect.objectContaining({ sessionId: 's_b' })));
    invoke.mockClear();
    fireEvent.pointerDown(panes()[0]!.querySelector('.transcript')!);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('git:diff', expect.objectContaining({ sessionId: 's_a' })));
    expect(invoke).not.toHaveBeenCalledWith('git:diff', expect.objectContaining({ sessionId: 's_b' }));
  });

  it('closes a pane without stopping, archiving or deleting its session', async () => {
    render(<App />);
    await splitWithB();
    invoke.mockClear();
    fireEvent.click(panes()[1]!.querySelector('[aria-label="Close pane"]')!);
    await waitFor(() => expect(panes()).toHaveLength(1));
    expect(useStore.getState().activeId).toBe('s_a');
    expect(paneText(0)).toContain('alpha question');
    const lifecycle = invoke.mock.calls.filter(([channel]) => /^sessions:(stop|interrupt|archive|delete)/.test(String(channel)));
    expect(lifecycle).toEqual([]);
    expect(useStore.getState().sessions.map((s) => s.id)).toEqual(['s_a', 's_b']);
    expect(useStore.getState().transcripts.s_b).toHaveLength(1);
    expect(sidebarRow('s_b')).toBeTruthy();
    expect(document.querySelector('.panes.split')).toBeNull();
  });

  it('closes the other pane when its session is archived, leaving the active one alone', async () => {
    render(<App />);
    await splitWithB();
    fireEvent.pointerDown(panes()[0]!.querySelector('.transcript')!);
    act(() => useStore.getState().setSessions([A, { ...B, archived: true }]));
    await waitFor(() => expect(panes()).toHaveLength(1));
    expect(useStore.getState().activeId).toBe('s_a');
    expect(paneText(0)).toContain('alpha question');
  });

  it('splits when a sidebar session is dropped on a pane edge and swaps when dropped on the other pane', async () => {
    render(<App />);
    const pane = panes()[0]!;
    pane.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800, x: 0, y: 0, toJSON: () => ({}) });
    const dt = dataTransfer();
    fireEvent.dragStart(sidebarRow('s_b'), { dataTransfer: dt });
    drag('dragOver', pane, dt, 980, 400);
    expect(pane.querySelector('.pane-drop-right')).not.toBeNull();
    drag('drop', pane, dt, 980, 400);
    await waitFor(() => expect(paneText(1)).toContain('beta question'));
    expect(paneText(0)).toContain('alpha question');
    expect(useStore.getState().activeId).toBe('s_b');

    // Dropping B onto A's pane moves it there; A takes B's place.
    const left = panes()[0]!;
    left.getBoundingClientRect = pane.getBoundingClientRect;
    drag('drop', left, dt, 500, 400);
    await waitFor(() => expect(paneText(0)).toContain('beta question'));
    expect(paneText(1)).toContain('alpha question');
  });
});

describe('bots in the split', () => {
  const chat = session('s_chat', 'Desktop Dev', '/data/bots/dev', { bot: { botId: 'dev', role: 'chat' } });
  const work = session('s_job', 'Stop the flicker', '/worktrees/flicker', { bot: { botId: 'dev', role: 'job', jobId: 'job_a' } });
  const bot = (over: Partial<Bot> = {}): Bot => ({
    id: 'dev', name: 'Desktop Dev', role: '', color: 'blue', harness: 'claude', projects: 'all', permissionMode: 'full-auto', merge: 'ask', proactivity: 'suggest',
    hours: { from: 8, to: 20 }, createdAt: 1, updatedAt: 1, chatSessionId: 's_chat', memory: [], ...over
  });
  const job = (over: Partial<BotJob> = {}): BotJob => ({
    id: 'job_a', botId: 'dev', title: 'Stop the flicker', brief: 'x', projectRoot: '/repo', createdAt: 2, updatedAt: 1, sessionIds: ['s_job'], extras: [],
    autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {}, ...over
  });
  const queued = job({ id: 'job_wait', title: 'Not started', createdAt: 1, sessionIds: [] });
  const botRow = () => screen.getByTestId('bot-row');
  const jobRow = (id = 'job_a') => document.querySelector<HTMLElement>(`[data-job-id="${id}"]`)!;
  const shown = () => useStore.getState().layout.panes.map((pane) => pane.sessionId);
  const calls = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel).map(([, request]) => request as unknown);
  const answer = (over: Record<string, (request: never) => unknown>) => invoke.mockImplementation(async (channel: string, request: never) =>
    over[channel] ? over[channel](request) : channel === 'harness:models' ? { models: [] } : channel === 'bots:open' ? { sessionId: 's_chat' } : channel === 'git:summary' ? null : channel === 'sessions:transcriptPage' ? { items: [], start: 0, total: 0, seq: 0 } : {});
  const box = (pane: HTMLElement) => { pane.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 800, right: 1000, bottom: 800, x: 0, y: 0, toJSON: () => ({}) }); return pane; };
  const lift = (row: HTMLElement) => { const dt = dataTransfer(); fireEvent.dragStart(row, { dataTransfer: dt }); return dt; };
  const menu = (row: HTMLElement) => { fireEvent.contextMenu(row); return screen.queryAllByRole('menuitem').map((item) => item.querySelector('.menu-item-label')!.textContent); };
  const click = async (row: HTMLElement, over = {}) => { await act(async () => { fireEvent.click(row, over); }); };

  beforeEach(() => {
    answer({});
    useStore.setState({
      settings: { ...settings, sidebarView: 'bots' } as AppSettings,
      sessions: [A, B, chat, work],
      transcripts: { s_a: [user('u_a', 'alpha question')], s_b: [user('u_b', 'beta question')], s_chat: [user('u_c', 'chat question')], s_job: [user('u_j', 'job question')] },
      loaded: { s_a: true, s_b: true, s_chat: true, s_job: true }
    } as never);
    useBots.setState({ bots: [bot()], jobs: [job(), queued], suggestions: [], restore: [], problem: undefined, loaded: true, editor: null, leftovers: null, showEnded: [] });
  });
  afterEach(() => { host.mac = false; });

  it('splits when a bot is dropped on a pane edge, swaps it from there, and replaces in the centre', async () => {
    render(<App />);
    const pane = box(panes()[0]!);
    const dt = lift(botRow());
    drag('dragOver', pane, dt, 20, 400);
    expect(pane.querySelector('.pane-drop-left')).not.toBeNull();
    drag('drop', pane, dt, 20, 400);
    await waitFor(() => expect(paneText(0)).toContain('chat question'));
    expect(paneText(1)).toContain('alpha question');
    expect(useStore.getState().activeId).toBe('s_chat');

    drag('drop', box(panes()[1]!), lift(botRow()), 500, 400);
    await waitFor(() => expect(paneText(1)).toContain('chat question'));
    expect(shown(), 'the two panes swapped').toEqual(['s_a', 's_chat']);

    drag('drop', box(panes()[0]!), lift(jobRow()), 500, 400);
    await waitFor(() => expect(paneText(0)).toContain('job question'));
    expect(shown()).toEqual(['s_job', 's_chat']);
  });

  it('splits when a job is dropped on an edge, by its first session, and offers no drag without one', async () => {
    useBots.setState({ jobs: [job({ sessionIds: ['s_job', 's_b'] }), queued] });
    render(<App />);
    expect(jobRow('job_wait').draggable).toBe(false);
    expect(jobRow().draggable).toBe(true);
    drag('drop', box(panes()[0]!), lift(jobRow()), 500, 790);
    await waitFor(() => expect(paneText(1)).toContain('job question'));
    expect(useStore.getState().layout.orientation).toBe('vertical');
    expect(shown()).toEqual(['s_a', 's_job']);
  });

  it.each([['Cmd', true, { metaKey: true }, { ctrlKey: true }], ['Ctrl', false, { ctrlKey: true }, { metaKey: true }]])('opens a bot or a job on the right with %s+click, and in the active pane without', async (_, mac, held, other) => {
    host.mac = mac;
    render(<App />);
    await click(botRow(), held);
    expect(shown()).toEqual(['s_a', 's_chat']);
    act(() => useStore.getState().focusPane(useStore.getState().layout.panes[0]!.id));
    await click(jobRow(), held);
    expect(shown()).toEqual(['s_a', 's_job']);
    // One that waits for its turn leads to its bot, here as well.
    await click(jobRow('job_wait'), held);
    expect(shown()).toEqual(['s_a', 's_chat']);
    act(() => useStore.getState().focusPane(useStore.getState().layout.panes[0]!.id));
    await click(jobRow(), other);
    expect(shown(), 'the other key is a plain click').toEqual(['s_job', 's_chat']);
  });

  it('offers "Open to the side" while there is room and it is not on screen, as a session does', async () => {
    render(<App />);
    expect(menu(botRow())).toEqual(['Open', 'Open to the side', 'Hide jobs', 'Settings', 'Archive']);
    await click(screen.getByRole('menuitem', { name: /Open to the side/ }));
    expect(shown()).toEqual(['s_a', 's_chat']);
    expect(menu(botRow()), 'both panes are taken').not.toContain('Open to the side');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(menu(jobRow())).toEqual([]);
    act(() => useStore.getState().closePane(useStore.getState().layout.activePaneId));
    expect(menu(jobRow('job_wait')), 'nothing to open').toEqual([]);
    expect(menu(jobRow())).toEqual(['Open to the side']);
    await click(screen.getByRole('menuitem', { name: /Open to the side/ }));
    expect(shown()).toEqual(['s_a', 's_job']);
    act(() => useStore.getState().closePane(useStore.getState().layout.panes[0]!.id));
    expect(menu(jobRow()), 'it is the one on screen').toEqual([]);
  });

  it.each([['none yet', null], ['one that is gone', 's_gone']])('makes the conversation of a bot that has %s, and then opens it to the side', async (_, chatSessionId) => {
    const made = { ...chat, id: 's_made' };
    useBots.setState({ bots: [bot({ chatSessionId })], jobs: [] });
    useStore.setState({ sessions: [A, B] });
    answer({ 'bots:open': () => ({ sessionId: 's_made' }), 'sessions:list': () => [A, B, made] });
    const view = render(<App />);
    expect(botRow().draggable, 'nothing to drop yet').toBe(false);
    await click(botRow(), { ctrlKey: true });
    expect(calls('bots:open')).toEqual([{ id: 'dev' }]);
    expect(shown()).toEqual(['s_a', 's_made']);
    view.unmount();

    useStore.setState({ sessions: [A, B], activeId: 's_a', layout: singlePaneLayout('s_a') });
    render(<App />);
    expect(menu(botRow())).toContain('Open to the side');
    await click(screen.getByRole('menuitem', { name: /Open to the side/ }));
    expect(shown()).toEqual(['s_a', 's_made']);
  });

  it('neither drags an archived bot nor opens it to the side', async () => {
    useBots.setState({ bots: [bot({ archived: true })], jobs: [] });
    useStore.setState({ sessions: [A, B, { ...chat, archived: true }] });
    render(<App />);
    fireEvent.click(screen.getByTestId('sidebar-archived'));
    expect(botRow().draggable).toBe(false);
    expect(menu(botRow())).toEqual(['Settings', 'Restore']);
    await click(botRow(), { ctrlKey: true });
    expect([shown(), calls('bots:open'), useBots.getState().editor]).toEqual([['s_a'], [], { botId: 'dev' }]);
  });

  it('marks the row whose session the other pane shows, or its bot while that is folded', async () => {
    const marked = () => [...document.querySelectorAll<HTMLElement>('.bot-tree .in-pane')].map((row) => row.dataset.treeKey);
    render(<App />);
    await click(botRow(), { ctrlKey: true });
    expect(marked(), 'the active one has its own marker').toEqual([]);
    act(() => useStore.getState().focusPane(useStore.getState().layout.panes[0]!.id));
    expect(marked()).toEqual(['dev']);
    expect(botRow().classList.contains('active')).toBe(false);
    await click(jobRow());
    expect(marked()).toEqual(['dev']);
    act(() => useStore.getState().focusPane(useStore.getState().layout.panes[1]!.id));
    expect(marked()).toEqual(['job_a']);
    act(() => useStore.getState().setView('settings'));
    expect(marked()).toEqual([]);
    // Beside an ordinary session, a folded bot stands in for its job.
    act(() => { useStore.getState().setView('chat'); useStore.setState({ settings: { ...settings, sidebarView: 'bots', expandedBots: { dev: false } } as AppSettings }); });
    act(() => useStore.getState().dropSession(useStore.getState().layout.panes[1]!.id, 'center', 's_a'));
    expect(shown()).toEqual(['s_job', 's_a']);
    expect(marked()).toEqual(['dev']);
  });

  describe('Start fresh', () => {
    const old = { ...chat, archived: true };
    const fresh = { ...chat, id: 's_fresh', createdAt: 2_000 };
    const press = async () => {
      act(() => useStore.setState({ panelOpen: true, panelTab: 'bot-memory' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Start fresh' }));
      await act(async () => { fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Start fresh' })); });
    };
    /** As the app does it: the archived one is pushed before the new one exists. */
    const restart = (then: () => unknown) => answer({ 'bots:fresh': () => { useStore.getState().setSessions([A, B, old, work]); return then(); }, 'sessions:list': () => [A, B, old, work, fresh] });

    it.each([['first', 0], ['second', 1]])('puts the new conversation in the %s pane, where the old one was, and leaves the rest of the split alone', async (_, at) => {
      restart(() => ({ sessionId: 's_fresh' }));
      render(<App />);
      act(() => useStore.getState().dropSession(useStore.getState().layout.activePaneId, at ? 'bottom' : 'top', 's_chat'));
      act(() => useStore.getState().resizePanes([0.7, 0.3]));
      const before = useStore.getState().layout;
      const other = panes()[1 - at]!.querySelector('.transcript');
      await press();
      expect(calls('bots:fresh')).toEqual([{ id: 'dev' }]);
      const { layout, activeId, toasts } = useStore.getState();
      expect(shown()).toEqual(at ? ['s_a', 's_fresh'] : ['s_fresh', 's_a']);
      expect(layout).toEqual({ ...before, panes: before.panes.map((pane) => (pane.sessionId === 's_chat' ? { ...pane, sessionId: 's_fresh' } : pane)) });
      expect([activeId, toasts]).toEqual(['s_fresh', []]);
      expect(panes()[1 - at]!.querySelector('.transcript'), 'never closed on the way').toBe(other);
    });

    it.each([
      ['closes its pane', (at: string[]) => useStore.getState().closePane(at[1]!), ['s_a'], 's_a'],
      ['puts another session there', (at: string[]) => { void useStore.getState().setActive('s_b'); useStore.getState().focusPane(at[0]!); }, ['s_a', 's_b'], 's_a'],
      ['goes on in the other pane', (at: string[]) => useStore.getState().focusPane(at[0]!), ['s_a', 's_fresh'], 's_a']
    ])('leaves the other pane and the active one alone when the user %s meanwhile', async (_, meanwhile, after, activeId) => {
      let reply: (value: unknown) => void = () => undefined;
      restart(() => new Promise((resolve) => { reply = resolve; }));
      render(<App />);
      act(() => useStore.getState().dropSession(useStore.getState().layout.activePaneId, 'right', 's_chat'));
      await press();
      act(() => meanwhile(useStore.getState().layout.panes.map((pane) => pane.id)));
      await act(async () => { reply({ sessionId: 's_fresh' }); });
      expect([shown(), useStore.getState().activeId]).toEqual([after, activeId]);
      if (after.includes('s_fresh')) expect(useStore.getState().loaded.s_fresh).toBe(true);
    });

    it('replaces the old conversation in a single pane, without a detour', async () => {
      restart(() => ({ sessionId: 's_fresh' }));
      useStore.setState({ activeId: 's_chat', layout: singlePaneLayout('s_chat') });
      render(<App />);
      await press();
      expect([shown(), useStore.getState().toasts]).toEqual([['s_fresh'], []]);
    });

    it('keeps the split and says so when no new conversation could be made, and closes panes as ever afterwards', async () => {
      restart(() => { throw new Error('No room left'); });
      render(<App />);
      act(() => useStore.getState().dropSession(useStore.getState().layout.activePaneId, 'right', 's_chat'));
      await press();
      expect(shown()).toEqual(['s_a', 's_chat']);
      expect(useStore.getState().toasts.map((toast) => toast.text)).toEqual([expect.stringContaining('No room left')]);
      act(() => useStore.getState().setSessions([A, B, chat, work]));
      act(() => useStore.getState().setSessions([A, B, old, work]));
      expect(shown()).toEqual(['s_a']);
    });
  });
});

describe('split restore at boot', () => {
  beforeEach(() => {
    localStorage.clear();
    useStore.setState({ booted: false, settings: null, sessions: [], activeId: null, layout: singlePaneLayout(), transcripts: {}, loaded: {} } as never);
    invoke.mockImplementation(async (channel: string, payload?: { id?: string }) => {
      if (channel === 'settings:get') return settings;
      if (channel === 'sessions:list') return [A, B];
      if (channel === 'terminal:list') return [];
      if (channel === 'sessions:transcriptPage') return { items: [payload?.id === 's_b' ? user('u_b', 'beta question') : user('u_a', 'alpha question')], start: 0, total: 1, seq: 0 };
      return null;
    });
  });

  it('brings back the last split with both transcripts loaded and the saved pane active', async () => {
    localStorage.setItem('vocs-code.sessionLayout', JSON.stringify({ orientation: 'vertical', panes: [{ id: 'p1', sessionId: 's_a' }, { id: 'p2', sessionId: 's_b' }], activePaneId: 'p2', sizes: [0.7, 0.3] }));
    await useStore.getState().boot();
    const st = useStore.getState();
    expect(st.layout.orientation).toBe('vertical');
    expect(st.layout.panes.map((p) => p.sessionId)).toEqual(['s_a', 's_b']);
    expect(st.activeId).toBe('s_b');
    expect(st.loaded).toMatchObject({ s_a: true, s_b: true });
  });

  it('falls back to the first session when the saved split names sessions that are gone', async () => {
    localStorage.setItem('vocs-code.sessionLayout', JSON.stringify({ orientation: 'horizontal', panes: [{ id: 'p1', sessionId: 's_gone' }, { id: 'p2', sessionId: 's_also_gone' }], activePaneId: 'p2', sizes: [0.5, 0.5] }));
    await useStore.getState().boot();
    const st = useStore.getState();
    expect(st.layout.panes.map((p) => p.sessionId)).toEqual(['s_a']);
    expect(st.activeId).toBe('s_a');
  });
});
