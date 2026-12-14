// Header: one row — the session's identity (title, harness, folder, branch), what it changed and the
// view actions. The 3-dot menu is gone, and fork/archive buttons behave exactly like the sidebar
// row's (same fork menu, same archive flow). Model, effort, permission and usage stay under the
// composer: SessionControls.
/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn().mockResolvedValue({});
(window as unknown as { harness: unknown }).harness = {
  platform: 'win32',
  invoke: invokeMock,
  on: vi.fn().mockReturnValue(() => undefined),
};

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Composer } from '../src/renderer/src/components/Composer';
import { Header } from '../src/renderer/src/components/Header';
import { SessionControls } from '../src/renderer/src/components/SessionControls';
import { ConfirmHost } from '../src/renderer/src/components/ui';
import { rememberEffort, setSessionEffort } from '../src/renderer/src/sessionActions';
import { useStore } from '../src/renderer/src/store';
import type { GitSummary, SessionMeta } from '../src/shared/types';

// Header owns an asynchronous shared Git subscription; release it before jsdom is torn down.
afterEach(async () => { await act(async () => { cleanup(); }); });

const session = (id = 's_h', patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  title: 'Header session',
  createdAt: 1_000,
  updatedAt: 1_000,
  config: { harness: 'pi', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'],
  cwd: 'G:/proj/a',
  status: 'idle',
  harnessRef: {},
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 },
  ...patch
});

/** `git` is what the session's Git summary reads back. */
function reset(git: Partial<GitSummary> = {}) {
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (channel: string) => (channel === 'git:summary' ? git : {}));
  useStore.setState({
    activeId: 's_h',
    view: 'chat',
    panelOpen: true,
    showThinking: true,
    toasts: [],
    models: {},
    modelCatalog: { pi: { models: [], loading: false } }
  });
}

function setup(patch: Partial<SessionMeta> = {}, withConfirm = false, git?: Partial<GitSummary>) {
  reset(git);
  return render(
    <>
      <Header session={session('s_h', patch)} />
      {withConfirm && <ConfirmHost />}
    </>
  );
}

/** The run controls the composer shows under the prompt of an ordinary session. */
function setupControls(patch: Partial<SessionMeta> = {}) {
  reset();
  return render(<SessionControls session={session('s_h', patch)} />);
}

describe('header actions', () => {
  it('keeps the panel toggle in the title row and drops the 3-dot menu', () => {
    const { container } = setup();
    const title = container.querySelector('.header-title') as HTMLElement;
    expect(title.querySelector('[aria-label="Toggle panel"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="More"]')).toBeNull();
  });

  it('shows the harness, project and session name in the header of a worktree session', () => {
    const { container } = setup({
      config: { harness: 'claude', projectRoot: 'G:\\proj\\a\\', permissionMode: 'ask' },
      cwd: 'G:\\proj\\a\\.vocs-code\\worktrees\\topic'
    });
    const title = container.querySelector('.header-title .session-label');
    expect(title?.textContent).toBe('Claude a | Header session');
    expect(title?.firstElementChild?.matches('.harness-pill[data-harness="claude"]')).toBe(true);
    expect(screen.getByTestId('session-title').title).toBe('Header session');
    expect(screen.getByRole('button', { name: 'Open session folder' }).textContent?.trim()).toBe('topic');
  });

  it('toggles thinking from the actions group, ahead of the panel toggle in the same row', () => {
    const { container } = setup();
    const actions = container.querySelector('.header-actions') as HTMLElement;
    // Order in the actions group: hide thinking, switch harness, fork, archive.
    const labels = [...actions.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') ?? '');
    expect(labels[0]).toBe('Hide thinking');
    expect(labels).toContain('Switch harness');
    expect(labels).toContain('Fork session');
    expect(labels).toContain('Archive session');
    fireEvent.click(actions.querySelector('[aria-label="Hide thinking"]') as HTMLElement);
    expect(useStore.getState().showThinking).toBe(false);
    // One header row: the actions share the title row and come before the panel toggle.
    const title = container.querySelector('.header-title') as HTMLElement;
    expect(title.contains(actions)).toBe(true);
    const toggle = title.querySelector('[aria-label="Toggle panel"]') as HTMLElement;
    expect(actions.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('fork button opens the same harness menu as the sidebar row and forks', async () => {
    const { container } = setup();
    const fork = container.querySelector('[aria-label="Fork session"]') as HTMLElement;
    expect(fork).toBeTruthy();
    fireEvent.click(fork);
    const items = [...document.querySelectorAll('.dropdown-menu .menu-item')];
    const labels = items.map((i) => i.textContent ?? '');
    // The session's own harness is offered first, then every other harness.
    expect(labels[0]).toContain('Fork into');
    expect(labels.some((l) => l.includes('Native'))).toBe(false);
    expect(labels.some((l) => l.includes('FreeHand'))).toBe(true);
    expect(labels.some((l) => l.includes('Claude'))).toBe(true);
    const claude = items.find((i) => (i.textContent ?? '').includes('Claude')) as HTMLElement;
    invokeMock.mockResolvedValueOnce(session('s_f', { config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] }));
    fireEvent.click(claude);
    expect(invokeMock).toHaveBeenCalledWith('sessions:fork', { id: 's_h', harness: 'claude' });
    await waitFor(() => expect(useStore.getState().activeId).toBe('s_f'));
  });

  it('archive button archives like the sidebar row', () => {
    const { container } = setup();
    const archive = container.querySelector('[aria-label="Archive session"]') as HTMLElement;
    expect(archive).toBeTruthy();
    fireEvent.click(archive);
    expect(invokeMock).toHaveBeenCalledWith('sessions:archive', { id: 's_h', archived: true });
  });

  it('worktree sessions confirm before archive removes the worktree', () => {
    const { container } = setup({ worktreeBranch: 'agent/a' }, true);
    expect((container.querySelector('[aria-label="Archive session"]') as HTMLElement).title).toBe('Archive & remove worktree');
    fireEvent.click(container.querySelector('[aria-label="Archive session"]') as HTMLElement);
    // Confirmation dialog first; nothing is archived until confirmed.
    expect(invokeMock).not.toHaveBeenCalledWith('sessions:archive', expect.anything());
    expect(document.querySelector('.modal')).toBeTruthy();
    // It pops up at the button rather than centred.
    expect(document.querySelector('.modal')?.classList.contains('is-anchored')).toBe(true);
    expect(container.querySelector('[aria-label="Archive session"]')?.hasAttribute('data-dialog-anchor')).toBe(true);
  });

  it('sums the changed files into one button that opens Changes', async () => {
    setup({}, false, {
      isRepo: true,
      branch: 'main',
      files: [
        { path: 'src/a.ts', status: 'M', staged: false, additions: 12, deletions: 4 },
        { path: 'src/b.ts', status: 'M', staged: true, additions: 3, deletions: 2 },
        // An untracked file reports its line count and no deletions.
        { path: 'notes.md', status: '?', staged: false, additions: 5 }
      ]
    });
    act(() => useStore.setState({ panelTab: 'files', panelOpen: false }));
    const changes = await screen.findByTitle('3 changed files — open Changes');
    expect(changes.textContent).toContain('3 files');
    expect(changes.textContent).toContain('+20');
    // A typographic minus (U+2212), not a hyphen.
    expect(changes.textContent).toContain('−6');
    fireEvent.click(changes);
    expect(useStore.getState().panelTab).toBe('changes');
    expect(useStore.getState().panelOpen).toBe(true);
  });

  it('shows no changed-files button for a clean working tree', async () => {
    setup({}, false, { isRepo: true, branch: 'main', files: [] });
    // The branch crumb comes from the same summary, so it has arrived before the absence is checked.
    await screen.findByTitle('Branch main — open the Git panel');
    expect(screen.queryByTitle(/changed files? — open Changes/)).toBeNull();
  });
});

describe('composer run controls', () => {
  it('names the provider in the pill and reads a pasted qualified name back', async () => {
    // A configured provider is what makes the first segment of a typed name a provider.
    useStore.setState({ settings: { providers: [{ id: 'openrouter' }] } } as never);
    const { container } = setupControls({ activeModel: { provider: 'deepseek', model: 'deepseek-v4-flash' } });
    const pill = container.querySelector('[title="Model"]') as HTMLElement;
    expect(pill.querySelector('.pill-text')?.textContent).toBe('deepseek/deepseek-v4-flash');
    expect(pill.getAttribute('aria-label')).toContain('deepseek/deepseek-v4-flash');

    fireEvent.click(pill);
    // A current model the catalog does not list still shows, checked, at the top of the Models column.
    const models = within(screen.getByRole('group', { name: 'Models' }));
    expect(models.getByRole('menuitemradio', { name: /^deepseek\/deepseek-v4-flash/, checked: true })).toBeTruthy();
    const search = screen.getByRole('textbox', { name: 'Search models' });
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: 'openrouter/deepseek/deepseek-flash' } });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Use “openrouter/deepseek/deepseek-flash”' }));

    // The aggregator route survives the round trip: the provider comes from the name, the model
    // keeps its own slash instead of it being read as a second provider boundary.
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith('sessions:setModel', {
        id: 's_h',
        model: { provider: 'openrouter', model: 'deepseek/deepseek-flash' }
      })
    );
  });

  it('shows effort beside the model and in the model menu, and keeps permissions as their own pill', () => {
    const { container } = setupControls({ activeEffort: 'high' });
    const pill = container.querySelector('[title="Model"]') as HTMLElement;
    expect(pill.querySelector('.pill-effort')?.textContent).toBe('high');
    fireEvent.click(pill);
    const reasoning = within(screen.getByRole('group', { name: 'Reasoning effort' }));
    expect(reasoning.getByRole('menuitemradio', { name: 'high', checked: true })).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('button', { name: 'More session controls' })).toBeNull();

    const permission = screen.getByRole('button', { name: 'Permission mode: Ask' });
    fireEvent.click(permission);
    fireEvent.click(screen.getByRole('menuitem', { name: /Accept edits/ }));
    expect(invokeMock).toHaveBeenCalledWith('sessions:setPermissionMode', { id: 's_h', mode: 'accept-edits' });
  });

  it('reads default in the model menu while no effort was chosen', () => {
    setupControls();
    fireEvent.click(screen.getByTitle('Model'));
    const reasoning = within(screen.getByRole('group', { name: 'Reasoning effort' }));
    expect(reasoning.getByText('Default', { exact: true })).toBeTruthy();
    expect(reasoning.queryByRole('menuitemradio', { checked: true })).toBeNull();
  });

  it('names the model provider-first in the pill, with the effort beside it as its own lighter label', () => {
    const opus = { provider: 'anthropic', model: 'claude-opus-5-5' };
    const { container } = setupControls({ config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask', model: opus, effort: 'xhigh' } as SessionMeta['config'] });
    act(() => useStore.setState({ models: { s_h: [{ id: opus.model, provider: opus.provider, displayName: 'Opus 5.5', supportedEfforts: ['low', 'high', 'xhigh'] }] } }));
    const pill = container.querySelector('[title="Model"]') as HTMLElement;
    expect(pill.querySelector('.pill-text')?.textContent).toBe('anthropic/Opus 5.5');
    expect(pill.querySelector('.pill-text')?.getAttribute('title')).toBe('anthropic/claude-opus-5-5');
    expect(pill.querySelector('.pill-effort')?.textContent).toBe('xhigh');
    // Effort follows the name, so the name truncates first and the effort stays readable.
    expect(pill.querySelector('.pill-text')?.nextElementSibling).toBe(pill.querySelector('.pill-effort'));
  });

  it('explains when a model takes no effort, and drops effort from the pill', () => {
    const haiku = { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' };
    const { container } = setupControls({ config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask', model: haiku } as SessionMeta['config'] });
    act(() => useStore.setState({ models: { s_h: [{ id: haiku.model, provider: haiku.provider, displayName: 'Haiku 4.5', supportedEfforts: [] }] } }));
    expect(container.querySelector('[title="Model"] .pill-effort')).toBeNull();

    fireEvent.click(container.querySelector('[title="Model"]') as HTMLElement);
    const reasoning = within(screen.getByRole('group', { name: 'Reasoning effort' }));
    expect(reasoning.getByText('Haiku 4.5 does not support reasoning effort')).toBeTruthy();
    // The harness's levels stay visible, all disabled and none checked.
    const levels = reasoning.getAllByRole('menuitemradio') as HTMLButtonElement[];
    expect(levels.map((l) => l.textContent?.trim())).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(levels.every((l) => l.disabled && l.getAttribute('aria-checked') === 'false')).toBe(true);
  });

  it('offers all of Claude’s effort levels inline when the model does not say which it takes', () => {
    setupControls({ config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] });
    fireEvent.click(screen.getByTitle('Model'));
    const reasoning = within(screen.getByRole('group', { name: 'Reasoning effort' }));
    expect(reasoning.getAllByRole('menuitemradio').map((item) => item.textContent?.trim())).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('keeps effort levels the harness offers but the model does not take visible and disabled', () => {
    const flash = { provider: 'deepseek', model: 'deepseek-flash' };
    const { container } = setupControls({ config: { harness: 'pi', projectRoot: 'G:/proj/a', permissionMode: 'ask', model: flash, effort: 'high' } as SessionMeta['config'] });
    act(() => useStore.setState({ models: { s_h: [{ id: flash.model, provider: flash.provider, displayName: 'Flash', supportedEfforts: ['low', 'high', 'max'] }] } }));
    fireEvent.click(container.querySelector('[title="Model"]') as HTMLElement);
    const levels = within(screen.getByRole('group', { name: 'Reasoning effort' })).getAllByRole('menuitemradio') as HTMLButtonElement[];
    expect(levels.map((l) => [l.textContent?.trim(), l.disabled])).toEqual([
      ['minimal', true], ['low', false], ['medium', true], ['high', false], ['xhigh', true], ['max', false]
    ]);
  });

  it('lists favourites first, then every catalog model by provider, and stays open while the model and effort change', async () => {
    const catalog = [
      { id: 'opus', provider: 'anthropic', displayName: 'Opus', contextWindow: 1_000_000 },
      { id: 'sonnet', provider: 'anthropic', displayName: 'Sonnet' },
      { id: 'mini', provider: 'anthropic', displayName: 'Mini' },
      { id: 'gpt-x', provider: 'openai', displayName: 'GPT X' }
    ];
    // A star for a model this catalog does not list stays out of Favourites.
    useStore.setState({ settings: { providers: [], favoriteModels: [{ provider: 'anthropic', model: 'mini' }, { provider: 'openai', model: 'gone' }] } } as never);
    const { container } = setupControls({ activeModel: { provider: 'anthropic', model: 'sonnet' } });
    act(() => useStore.setState({ models: { s_h: catalog } }));

    fireEvent.click(container.querySelector('[title="Model"]') as HTMLElement);
    const column = screen.getByRole('group', { name: 'Models' });
    expect([...column.querySelectorAll('.mpc-group')].map((g) => g.textContent)).toEqual(['Favourites', 'anthropic', 'openai']);
    expect(within(column).getAllByRole('menuitemradio').map((row) => row.querySelector('.mpc-row-name')?.textContent)).toEqual(['anthropic/mini', 'anthropic/opus', 'anthropic/sonnet', 'openai/gpt-x']);
    expect(within(column).getByRole('menuitemradio', { name: /^anthropic\/sonnet/, checked: true })).toBeTruthy();
    expect(within(column).getByRole('menuitemradio', { name: /^anthropic\/opus/ }).textContent).toContain('1.00M');

    fireEvent.click(within(column).getByRole('menuitemradio', { name: /^anthropic\/mini/ }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('sessions:setModel', { id: 's_h', model: { provider: 'anthropic', model: 'mini' } }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'high' }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('sessions:setEffort', { id: 's_h', effort: 'high' }));
    // Both choices were made in one visit: the panel is still open.
    expect(screen.getByRole('group', { name: 'Models' })).toBeTruthy();

    fireEvent.change(screen.getByRole('textbox', { name: 'Search models' }), { target: { value: 'gpt' } });
    expect(within(screen.getByRole('group', { name: 'Models' })).getAllByRole('menuitemradio')).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Search models' }), { key: 'Enter' });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('sessions:setModel', { id: 's_h', model: { provider: 'openai', model: 'gpt-x' } }));
    // Enter picks like a click does, so the panel stays open for the next choice.
    expect(screen.getByRole('group', { name: 'Models' })).toBeTruthy();
  });

  it('picks the model whose id was typed in full on Enter, even when a starred longer id sorts first', async () => {
    useStore.setState({ settings: { providers: [], favoriteModels: [{ provider: 'openai', model: 'gpt-5.4-mini' }] } } as never);
    const { container } = setupControls({ activeModel: { provider: 'openai', model: 'gpt-4.1' } });
    act(() => useStore.setState({ models: { s_h: ['gpt-4.1', 'gpt-5.4', 'gpt-5.4-mini'].map((id) => ({ id, provider: 'openai', displayName: id })) } }));
    fireEvent.click(container.querySelector('[title="Model"]') as HTMLElement);
    const search = screen.getByRole('textbox', { name: 'Search models' });
    fireEvent.change(search, { target: { value: 'openai/gpt-5.4' } });
    // Both rows match the text and the favourite lists first, but the exact id wins.
    expect(within(screen.getByRole('group', { name: 'Models' })).getAllByRole('menuitemradio').map((r) => r.getAttribute('aria-label'))).toEqual(['openai/gpt-5.4-mini', 'openai/gpt-5.4']);
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('sessions:setModel', { id: 's_h', model: { provider: 'openai', model: 'gpt-5.4' } }));
    expect(invokeMock).not.toHaveBeenCalledWith('sessions:setModel', { id: 's_h', model: { provider: 'openai', model: 'gpt-5.4-mini' } });
  });

  it('stars and unstars models from their rows, each write building on the one before', () => {
    useStore.setState({ settings: { providers: [], favoriteModels: [{ provider: 'p', model: 'a' }] } } as never);
    const { container } = setupControls({ activeModel: { provider: 'p', model: 'a' } });
    act(() => useStore.setState({ models: { s_h: ['a', 'b', 'c'].map((id) => ({ id, provider: 'p', displayName: id.toUpperCase() })) } }));
    fireEvent.click(container.querySelector('[title="Model"]') as HTMLElement);
    // No settings push arrives between the clicks: each write still carries the earlier ones.
    fireEvent.click(screen.getByRole('button', { name: 'Add p/b to favourites' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add p/c to favourites' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove p/a from favourites' }));
    expect(invokeMock.mock.calls.filter(([channel]) => channel === 'settings:update').map(([, request]) => request)).toEqual([
      { favoriteModels: [{ provider: 'p', model: 'a' }, { provider: 'p', model: 'b' }] },
      { favoriteModels: [{ provider: 'p', model: 'a' }, { provider: 'p', model: 'b' }, { provider: 'p', model: 'c' }] },
      { favoriteModels: [{ provider: 'p', model: 'b' }, { provider: 'p', model: 'c' }] }
    ]);
  });

  it.each([
    // Star A and B, unstar B, then star C while the earlier writes are still landing.
    { name: 'an unstar between stars', clicks: ['Add p/a', 'Add p/b', 'Remove p/b'], last: 'Add p/c', saved: ['a', 'c'] },
    // Star A, unstar it, then star B: the old empty list must not count as the unstar landing.
    { name: 'a star undone before it landed', clicks: ['Add p/a', 'Remove p/a'], last: 'Add p/b', saved: ['b'] }
  ])('keeps quick favourite changes when earlier writes land in between: $name', async ({ clicks, last, saved }) => {
    const ref = (model: string) => ({ provider: 'p', model });
    useStore.setState({ settings: { providers: [], favoriteModels: [] } } as never);
    const { container } = setupControls({ activeModel: ref('a') as never });
    // Main saves each write, pushes the saved settings, and only then answers (handlers/settings-providers.ts).
    const writes: { list: { provider: string; model: string }[]; land: () => void }[] = [];
    invokeMock.mockImplementation((channel: string, request: { favoriteModels?: { provider: string; model: string }[] }) => {
      if (channel !== 'settings:update') return Promise.resolve({});
      return new Promise((resolve) => {
        const list = request.favoriteModels ?? [];
        writes.push({ list, land: () => { useStore.setState({ settings: { providers: [], favoriteModels: list } } as never); resolve({}); } });
      });
    });
    act(() => useStore.setState({ models: { s_h: ['a', 'b', 'c'].map((id) => ({ id, provider: 'p', displayName: id })) } }));
    fireEvent.click(container.querySelector('[title="Model"]') as HTMLElement);
    const star = (label: string) => fireEvent.click(screen.getByRole('button', { name: `${label} to favourites`.replace(/^Remove (.*) to /, 'Remove $1 from ') }));
    for (const click of clicks) star(click);
    // All but the newest earlier write land (push, then answer) before the last change is made.
    const inFlight = writes.at(-1)!;
    for (const write of writes.slice(0, -1)) await act(async () => write.land());
    star(last);
    expect(writes.at(-1)!.list).toEqual(saved.map(ref));
    // The writes are serialized in main, so they land in order.
    await act(async () => inFlight.land());
    await act(async () => writes.at(-1)!.land());
    expect(useStore.getState().settings?.favoriteModels).toEqual(saved.map(ref));
    for (const id of ['a', 'b', 'c']) {
      expect(screen.getByRole('button', { name: new RegExp(`^${saved.includes(id) ? 'Remove' : 'Add'} p/${id} `) })).toBeTruthy();
    }
  });

  it('re-places the open panel when its pane resizes under it', () => {
    const observers: { target?: Element; callback: () => void }[] = [];
    vi.stubGlobal('ResizeObserver', class {
      entry: { target?: Element; callback: () => void };
      constructor(callback: () => void) { this.entry = { callback }; observers.push(this.entry); }
      observe(target: Element) { this.entry.target = target; }
      disconnect() {}
      unobserve() {}
    });
    try {
      reset();
      const { container } = render(<div className="pane"><div className="composer"><SessionControls session={session('s_h')} /></div></div>);
      const pill = container.querySelector('[title="Model"]') as HTMLElement;
      let top = 800;
      pill.getBoundingClientRect = () => ({ top, bottom: top + 28, left: 300, right: 500, width: 200, height: 28, x: 300, y: top, toJSON: () => ({}) });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
      fireEvent.click(pill);
      const panel = () => document.querySelector('.model-panel') as HTMLElement;
      expect(panel().dataset.side).toBe('above');
      // It watches the pane, not the composer: a vertical split moves the composer without resizing it.
      const watcher = observers.find((o) => o.target);
      expect(watcher?.target?.className).toBe('pane');
      top = 200;
      act(() => watcher!.callback());
      expect([panel().dataset.side, panel().style.getPropertyValue('--mpc-room')]).toEqual(['below', '656px']);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('prefers an exact provider/model over an aggregator id that reads the same on Enter', async () => {
    useStore.setState({ settings: { providers: [], favoriteModels: [] } } as never);
    const { container } = setupControls({ activeModel: { provider: 'openai', model: 'gpt-4.1' } });
    act(() => useStore.setState({ models: { s_h: [
      { id: 'openai/gpt-5.4', provider: 'openrouter', displayName: 'GPT 5.4 via OpenRouter' },
      { id: 'gpt-5.4', provider: 'openai', displayName: 'GPT 5.4' }
    ] } }));
    fireEvent.click(container.querySelector('[title="Model"]') as HTMLElement);
    const search = screen.getByRole('textbox', { name: 'Search models' });
    fireEvent.change(search, { target: { value: 'openai/gpt-5.4' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('sessions:setModel', { id: 's_h', model: { provider: 'openai', model: 'gpt-5.4' } }));
  });

  it('opens above the pill when there is room, below it near the top of the window, and never taller than the room', () => {
    const { container } = setupControls();
    const pill = container.querySelector('[title="Model"]') as HTMLElement;
    const at = (top: number) => {
      pill.getBoundingClientRect = () => ({ top, bottom: top + 28, left: 300, right: 500, width: 200, height: 28, x: 300, y: top, toJSON: () => ({}) });
      fireEvent.click(pill);
      const panel = document.querySelector('.model-panel') as HTMLElement;
      const result = [panel.dataset.side, panel.style.getPropertyValue('--mpc-room')];
      fireEvent.mouseDown(document.body);
      return result;
    };
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 900 });
    expect(at(800)).toEqual(['above', '784px']);
    // The upper pane of a vertical split: too little room above, more below.
    expect(at(200)).toEqual(['below', '656px']);
    expect(at(400)).toEqual(['above', '384px']);
  });

  it('keeps one tab stop per column and closes when focus leaves the panel', () => {
    const catalog = ['a', 'b'].map((id) => ({ id, provider: 'p', displayName: id.toUpperCase() }));
    const { container } = setupControls({ activeModel: { provider: 'p', model: 'b' }, activeEffort: 'medium' });
    act(() => useStore.setState({ models: { s_h: catalog } }));
    const outside = document.createElement('button');
    document.body.append(outside);
    const pill = container.querySelector('[title="Model"]') as HTMLElement;
    fireEvent.click(pill);
    // Every menu item in each column, including the Fast mode switch under the levels.
    const stops = () => [...document.querySelectorAll<HTMLElement>('[data-mpc-col]')].map((col) =>
      [...col.querySelectorAll<HTMLElement>('[role^="menuitem"]')].filter((el) => el.tabIndex === 0).map((el) => el.getAttribute('aria-label') ?? el.textContent));
    expect(stops()).toEqual([['Pi'], ['p/b'], ['medium']]);
    // Tab out of the panel dismisses it, as a menu does.
    fireEvent.blur(screen.getByRole('textbox', { name: 'Search models' }), { relatedTarget: outside });
    expect(screen.queryByRole('group', { name: 'Models' })).toBeNull();
    // So does Shift+Tab back to the pill that opened it.
    fireEvent.click(pill);
    fireEvent.blur(screen.getByRole('textbox', { name: 'Search models' }), { relatedTarget: pill });
    expect(screen.queryByRole('group', { name: 'Models' })).toBeNull();
    // A press on the pill moves focus there too, but that is the pill's own toggle, not Tab.
    fireEvent.click(pill);
    fireEvent.pointerDown(pill);
    fireEvent.blur(screen.getByRole('textbox', { name: 'Search models' }), { relatedTarget: pill });
    expect(screen.getByRole('group', { name: 'Models' })).toBeTruthy();
    fireEvent.pointerUp(pill);
    outside.remove();
  });

  it('leaves the search box with Left and Right only from the ends of its text', () => {
    const { container } = setupControls({ activeModel: { provider: 'p', model: 'a' }, activeEffort: 'low' });
    act(() => useStore.setState({ models: { s_h: [{ id: 'a', provider: 'p', displayName: 'A' }] } }));
    fireEvent.click(container.querySelector('[title="Model"]') as HTMLElement);
    const search = screen.getByRole('textbox', { name: 'Search models' }) as HTMLInputElement;
    fireEvent.change(search, { target: { value: 'zz' } });
    // No catalog row matches; only the typed-id row is left, and the arrows still lead out of the column.
    search.setSelectionRange(1, 1);
    expect(fireEvent.keyDown(search, { key: 'ArrowRight' })).toBe(true); // Left to the caret.
    expect(document.activeElement).toBe(search);
    search.setSelectionRange(2, 2);
    fireEvent.keyDown(search, { key: 'ArrowRight' });
    expect((document.activeElement as HTMLElement).textContent).toBe('low');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowLeft' });
    expect((document.activeElement as HTMLElement).textContent).toBe('Use “zz”');
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(search);
    search.setSelectionRange(0, 0);
    fireEvent.keyDown(search, { key: 'ArrowLeft' });
    expect((document.activeElement as HTMLElement).getAttribute('aria-label')).toBe('Pi');
  });

  it('still closes a menu when another overlay, not its own confirmation, is pressed', () => {
    const { container } = setupControls();
    fireEvent.click(screen.getByRole('button', { name: 'Permission mode: Ask' }));
    expect(screen.getByRole('menuitem', { name: /Accept edits/ })).toBeTruthy();
    // An unrelated anchored dialog (as the command palette or another popover would be).
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop is-anchored';
    backdrop.innerHTML = '<div class="modal is-anchored" role="dialog"><button>Elsewhere</button></div>';
    document.body.append(backdrop);
    fireEvent.mouseDown(backdrop.querySelector('button')!);
    expect(screen.queryByRole('menuitem', { name: /Accept edits/ })).toBeNull();
    backdrop.remove();
    expect(container).toBeTruthy();
  });

  it('moves with the arrow keys within a column and across columns', () => {
    const catalog = ['a', 'b'].map((id) => ({ id, provider: 'p', displayName: id.toUpperCase() }));
    useStore.setState({ settings: { providers: [], favoriteModels: [] } } as never);
    const { container } = setupControls({ activeModel: { provider: 'p', model: 'b' }, activeEffort: 'medium' });
    act(() => useStore.setState({ models: { s_h: catalog } }));
    fireEvent.click(container.querySelector('[title="Model"]') as HTMLElement);
    const focused = () => document.activeElement as HTMLElement;
    const search = screen.getByRole('textbox', { name: 'Search models' });
    expect(focused()).toBe(search);
    fireEvent.keyDown(focused(), { key: 'ArrowDown' });
    expect(focused().textContent).toContain('p/a');
    fireEvent.keyDown(focused(), { key: 'ArrowDown' });
    expect(focused().textContent).toContain('p/b');
    // Across columns, focus lands on that column's checked row.
    fireEvent.keyDown(focused(), { key: 'ArrowRight' });
    expect(focused().textContent).toBe('medium');
    // Fast mode is unavailable on this route, so End stops at the last level instead of the switch.
    fireEvent.keyDown(focused(), { key: 'End' });
    expect(focused().textContent).toBe('max');
    fireEvent.keyDown(focused(), { key: 'ArrowLeft' });
    expect(focused().textContent).toContain('p/b');
    fireEvent.keyDown(focused(), { key: 'ArrowLeft' });
    expect(focused().getAttribute('aria-checked')).toBe('true');
    expect(focused().textContent).toContain('Pi');
    fireEvent.keyDown(focused(), { key: 'ArrowRight' });
    fireEvent.keyDown(focused(), { key: 'Home' });
    expect(focused().textContent).toContain('p/a');
    fireEvent.keyDown(focused(), { key: 'ArrowUp' });
    expect(focused()).toBe(search);
  });

  it('remembers a successful reasoning effort switch for the next session', async () => {
    const { container } = setupControls({ activeEffort: 'low' });
    invokeMock.mockClear();
    let resolveSwitch!: (value: unknown) => void;
    invokeMock.mockImplementation((channel: string) => {
      if (channel === 'sessions:setEffort') return new Promise((resolve) => { resolveSwitch = resolve; });
      return Promise.resolve({});
    });

    fireEvent.click(container.querySelector('[title="Model"]') as HTMLElement);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'high' }));

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('sessions:setEffort', { id: 's_h', effort: 'high' }));
    expect(invokeMock).not.toHaveBeenCalledWith('settings:update', expect.anything());
    resolveSwitch({});
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('settings:update', { defaultEffort: 'high' }));
  });

  it('does not remember a reasoning effort switch that fails', async () => {
    const { container } = setupControls({ activeEffort: 'low' });
    invokeMock.mockClear();
    invokeMock.mockImplementation((channel: string) => channel === 'sessions:setEffort' ? Promise.reject(new Error('unsupported')) : Promise.resolve({}));

    fireEvent.click(container.querySelector('[title="Model"]') as HTMLElement);
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'high' }));

    await waitFor(() => expect(useStore.getState().toasts.some((toast) => toast.text.includes('unsupported'))).toBe(true));
    expect(invokeMock).not.toHaveBeenCalledWith('settings:update', expect.anything());
  });

  it('keeps the latest effort choice across live and new-session surfaces', async () => {
    setupControls();
    invokeMock.mockClear();
    let resolveHigh!: (value: unknown) => void;
    invokeMock.mockImplementation((channel: string, request: { effort?: string }) => {
      if (channel === 'sessions:setEffort' && request.effort === 'high') return new Promise((resolve) => { resolveHigh = resolve; });
      return Promise.resolve({});
    });

    const liveSwitch = setSessionEffort('s_h', 'high', vi.fn());
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('sessions:setEffort', { id: 's_h', effort: 'high' }));
    await rememberEffort('max');
    resolveHigh({});
    await liveSwitch;

    expect(invokeMock.mock.calls.filter(([channel]) => channel === 'sessions:setEffort' || channel === 'settings:update')).toEqual([
      ['sessions:setEffort', { id: 's_h', effort: 'high' }],
      ['settings:update', { defaultEffort: 'max' }]
    ]);
  });

  it('switches harness in place from the header button and composer model menu, and clears stale reported models on harness change', async () => {
    const { container, unmount } = setup({ config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] });
    fireEvent.click(container.querySelector('[aria-label="Switch harness"]') as HTMLElement);
    const headerItems = [...document.querySelectorAll('.dropdown-menu .menu-item')];
    expect(headerItems[0]?.textContent).toContain('Switch harness');
    const ag = headerItems.find((i) => (i.textContent ?? '').includes('Antigravity')) as HTMLElement;
    invokeMock.mockResolvedValueOnce(session('s_h', { config: { harness: 'antigravity', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] }));
    fireEvent.click(ag);
    expect(invokeMock).toHaveBeenCalledWith('sessions:switchHarness', { id: 's_h', harness: 'antigravity' });
    unmount();

    // The composer model panel lists every harness in its first column, the current one first and checked.
    const controls = setupControls({ config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] });
    fireEvent.click(controls.container.querySelector('[title="Model"]') as HTMLElement);
    const harnessGroup = within(screen.getByRole('group', { name: 'Harness' }));
    const rows = harnessGroup.getAllByRole('menuitemradio');
    expect(rows[0].textContent).toContain('Claude');
    expect(rows[0].getAttribute('aria-checked')).toBe('true');
    expect(screen.getByLabelText('Current selection').textContent).toMatch(/^Claude/);
    invokeMock.mockResolvedValueOnce(session('s_h', { config: { harness: 'freehand', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] }));
    fireEvent.click(harnessGroup.getByRole('menuitemradio', { name: /^FreeHand/ }));
    expect(invokeMock).toHaveBeenCalledWith('sessions:switchHarness', { id: 's_h', harness: 'freehand' });
    // The catalog belongs to the harness, so switching closes the panel.
    expect(screen.queryByRole('group', { name: 'Harness' })).toBeNull();

    // Store invalidates the previous runtime's reported model list when config.harness changes.
    const before = session('s_h', { config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] });
    const after = session('s_h', { config: { harness: 'antigravity', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] });
    act(() => {
      useStore.setState({
        sessions: [before],
        models: { s_h: [{ id: 'claude-sonnet-4-5', provider: 'anthropic', displayName: 'Sonnet' }] }
      });
      useStore.getState().setSessions([after]);
    });
    expect(useStore.getState().models.s_h).toBeUndefined();
  });

  it('disables switching harness while a turn is running or ongoing background work is active', () => {
    const running = setupControls({ status: 'running', config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] });
    fireEvent.click(running.container.querySelector('[title="Model"]') as HTMLElement);
    const harnessGroup = within(screen.getByRole('group', { name: 'Harness' }));
    const others = (group: typeof harnessGroup) => group.getAllByRole('menuitemradio', { checked: false }) as HTMLButtonElement[];
    expect(others(harnessGroup).length).toBeGreaterThan(0);
    expect(others(harnessGroup).every((row) => row.disabled)).toBe(true);
    expect(harnessGroup.getByText('Wait for the current turn to finish before switching harnesses.')).toBeTruthy();
    running.unmount();

    const ongoing = setupControls({
      status: 'idle',
      ongoing: [{ id: 'bg_1', kind: 'task', label: 'Build', startedAt: 1 }],
      config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config']
    });
    fireEvent.click(ongoing.container.querySelector('[title="Model"]') as HTMLElement);
    const ongoingGroup = within(screen.getByRole('group', { name: 'Harness' }));
    expect(others(ongoingGroup).every((row) => row.disabled)).toBe(true);
  });

  it('drills into ACP presets from the header, and lists each preset as its own composer harness row', () => {
    const presets = [
      { id: 'dsh', name: 'DeepSeek Harness', description: 'DeepSeek ACP', command: 'dsh', args: [] },
      { id: 'gemini-cli', name: 'Gemini CLI', description: 'Gemini ACP', command: 'gemini', args: [] }
    ];
    const { container, unmount } = setup({ config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] });
    act(() => {
      useStore.setState({ settings: { acpAgents: presets } as never });
    });
    fireEvent.click(container.querySelector('[aria-label="Switch harness"]') as HTMLElement);
    fireEvent.click(screen.getByRole('menuitem', { name: /^ACP/ }));
    expect(screen.getByRole('button', { name: 'Back to harnesses' })).toBeTruthy();
    invokeMock.mockResolvedValueOnce(session('s_h', { config: { harness: 'acp', acpAgent: 'gemini-cli', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Gemini CLI/ }));
    expect(invokeMock).toHaveBeenCalledWith('sessions:switchHarness', { id: 's_h', harness: 'acp', acpAgent: 'gemini-cli' });
    unmount();

    // The composer panel lists each preset by name under an ACP heading, the current one checked.
    const controls = setupControls({ config: { harness: 'acp', acpAgent: 'dsh', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] });
    act(() => {
      useStore.setState({ settings: { acpAgents: presets } as never });
    });
    fireEvent.click(controls.container.querySelector('[title="Model"]') as HTMLElement);
    const column = screen.getByRole('group', { name: 'Harness' });
    const harness = within(column);
    expect([...column.querySelectorAll('.mpc-group')].map((g) => g.textContent)).toEqual(['ACP']);
    const rows = harness.getAllByRole('menuitemradio');
    expect(rows.slice(-2).map((row) => row.textContent)).toEqual(['DeepSeek Harness', 'Gemini CLI']);
    expect(harness.getByRole('menuitemradio', { checked: true }).getAttribute('aria-label')).toBe('ACP · DeepSeek Harness');
    expect(screen.getByLabelText('Current selection').textContent).toMatch(/^ACP · DeepSeek Harness/);
    invokeMock.mockResolvedValueOnce(session('s_h', { config: { harness: 'acp', acpAgent: 'gemini-cli', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] }));
    // Each preset's description tells similar presets apart.
    expect(harness.getByRole('menuitemradio', { name: /ACP · Gemini CLI/ }).getAttribute('title')).toContain('Gemini ACP');
    fireEvent.click(harness.getByRole('menuitemradio', { name: /ACP · Gemini CLI/ }));
    expect(invokeMock).toHaveBeenCalledWith('sessions:switchHarness', { id: 's_h', harness: 'acp', acpAgent: 'gemini-cli' });
    controls.unmount();

    // A session saved without a preset runs the default one, so that row is the current one.
    const implicit = setupControls({ config: { harness: 'acp', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] });
    act(() => {
      useStore.setState({ settings: { acpAgents: presets } as never });
    });
    fireEvent.click(implicit.container.querySelector('[title="Model"]') as HTMLElement);
    expect(within(screen.getByRole('group', { name: 'Harness' })).getByRole('menuitemradio', { checked: true }).getAttribute('aria-label')).toBe('ACP · DeepSeek Harness');
    implicit.unmount();

    // With no preset, ACP shows why it cannot be picked.
    const bare = setupControls({ config: { harness: 'claude', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'] });
    act(() => {
      useStore.setState({ settings: { acpAgents: [] } as never });
    });
    fireEvent.click(bare.container.querySelector('[title="Model"]') as HTMLElement);
    const acp = within(screen.getByRole('group', { name: 'Harness' })).getByRole('menuitemradio', { name: /^ACP/ }) as HTMLButtonElement;
    expect(acp.disabled).toBe(true);
    expect(acp.textContent).toContain('No preset');
  });

  it('shows the receiving harness handoff banner in the composer and lets the user continue without prior chat', async () => {
    reset();
    const s = session('s_h', {
      config: { harness: 'antigravity', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'],
      pendingForkContext: true
    });
    useStore.setState({ sessions: [s], layout: { panes: [{ id: 'p1', sessionId: 's_h' }], activePaneId: 'p1', split: null } as never });
    render(<Composer session={s} />);
    const banner = screen.getByTestId('composer-handoff-banner');
    expect(banner.textContent).toContain('Google Antigravity');
    expect(banner.textContent).toContain('prior chat context');
    fireEvent.click(within(banner).getByRole('button', { name: 'Continue without prior chat' }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('sessions:discardHandoff', { id: 's_h' }));
  });

  it('hides desktop-only switch and handoff-discard controls when the transport disallows them', () => {
    const h = window.harness as unknown as { can?: (channel: string) => boolean };
    h.can = (channel: string) => channel !== 'sessions:switchHarness' && channel !== 'sessions:discardHandoff';
    try {
      const { container, unmount } = setup();
      expect(container.querySelector('[aria-label="Switch harness"]')).toBeNull();
      unmount();

      reset();
      const s = session('s_h', {
        config: { harness: 'antigravity', projectRoot: 'G:/proj/a', permissionMode: 'ask' } as SessionMeta['config'],
        pendingForkContext: true
      });
      useStore.setState({ sessions: [s], layout: { panes: [{ id: 'p1', sessionId: 's_h' }], activePaneId: 'p1', split: null } as never });
      render(<Composer session={s} />);
      const banner = screen.getByTestId('composer-handoff-banner');
      expect(within(banner).queryByRole('button', { name: 'Continue without prior chat' })).toBeNull();
    } finally {
      delete h.can;
    }
  });
});
