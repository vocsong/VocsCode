/** @vitest-environment jsdom */
import { PI_SDK_COMPATIBLE_VERSION } from '../resources/pi/sdk-version.mjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AppSettings, PiSdkInstallStatus, SessionMeta } from '../src/shared/types';
import { DEFAULT_DICTATION } from '../src/shared/dictation';
import { claudeSdkCatalog, mergeClaudeCatalog } from '../src/main/models/claude-catalog';

const { invoke, recording, startRecording } = vi.hoisted(() => {
  const recording = {
    stop: vi.fn(async (): Promise<Uint8Array | null> => new Uint8Array([82, 73, 70, 70, 1, 2, 3])),
    cancel: vi.fn(),
    level: () => 0.4,
  };
  return {
    invoke: vi.fn(),
    recording,
    startRecording: vi.fn(async () => recording),
  };
});
vi.mock('../src/renderer/src/api', () => ({
  invoke,
  on: vi.fn(),
  isMac: false,
  modKey: 'Ctrl',
  canInvoke: () => true,
}));
vi.mock('../src/renderer/src/dictation', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/dictation')>()),
  startRecording,
}));

import { NewSessionDialog } from '../src/renderer/src/components/NewSessionDialog';
import { useStore } from '../src/renderer/src/store';

const settings = {
  defaultHarness: 'claude',
  defaultPermissionMode: 'ask',
  defaultEffort: undefined,
  defaultModelByHarness: {},
  folderSessionDefaults: {},
  favoriteModels: [],
  acpAgents: [],
} as unknown as AppSettings;

const createdSession = {
  id: 'new-session',
  title: 'New session',
  config: { harness: 'claude', projectRoot: 'G:/project', permissionMode: 'ask' },
} as SessionMeta;

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  invoke.mockReset();
  startRecording.mockReset();
  startRecording.mockImplementation(async () => recording);
  recording.stop.mockClear();
  recording.cancel.mockClear();
  invoke.mockImplementation(async (channel: string) => {
    if (channel === 'harness:models') return { models: [] };
    if (channel === 'sessions:create') return createdSession;
    if (channel === 'git:folderIsRepo') return { isRepo: true };
    if (channel === 'dictation:transcribe') return { text: 'voice prompt', engine: 'cloud', ms: 12 };
    if (channel === 'dictation:status') return { supported: true, models: [], server: 'stopped', build: { id: 'win-x64-cpu', label: 'CPU', bytes: 1, installed: false } };
    return {};
  });
  useStore.setState({
    settings,
    sessions: [],
    activeId: null,
    availability: {},
    modelCatalog: {},
    view: 'chat',
    toasts: [],
    newSessionRoot: 'G:/project',
    openNewSession: vi.fn(),
    setActive: vi.fn().mockResolvedValue(undefined),
    toast: vi.fn(),
  } as never);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('NewSessionDialog', () => {
  it('asks main for its cached catalog on open and harness switches, and rediscovers only on Recheck', async () => {
    render(<NewSessionDialog />);
    const modelCalls = () => invoke.mock.calls.filter(([channel]) => channel === 'harness:models').map(([, req]) => req as { harness: string; refresh?: boolean });
    await waitFor(() => expect(modelCalls()).toHaveLength(1));
    expect(modelCalls()[0]).toMatchObject({ harness: 'claude' });
    expect(modelCalls()[0].refresh).toBeUndefined();

    const recheck = screen.getByRole('button', { name: 'Recheck models and sign-in' }) as HTMLButtonElement;
    await waitFor(() => expect(recheck.disabled).toBe(false));
    fireEvent.click(recheck);
    await waitFor(() => expect(modelCalls()).toHaveLength(2));
    expect(modelCalls()[1]).toMatchObject({ harness: 'claude', refresh: true });

    // The recheck was for that harness only: the next switch is served from the cache again.
    await waitFor(() => expect(recheck.disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Pi (CLI / RPC)' }));
    await waitFor(() => expect(modelCalls()).toHaveLength(3));
    expect(modelCalls()[2]).toMatchObject({ harness: 'pi' });
    expect(modelCalls()[2].refresh).toBeUndefined();
  });

  it('shows separate Pi cards, defaults to CLI, and sends the selected runtime only for this chat', async () => {
    useStore.setState({
      settings: { ...settings, defaultHarness: 'pi' },
      availability: { pi: { available: true, authenticated: true, authMethod: 'subscription' } },
    });
    const dialog = render(<NewSessionDialog />);
    const cli = () => screen.getByRole('button', { name: 'Pi (CLI / RPC)' });
    const sdk = () => screen.getByRole('button', { name: 'Pi (SDK)' });
    const start = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Start session/ });
    expect(screen.getByRole('group', { name: 'CLI / RPC' }).contains(cli())).toBe(true);
    expect(screen.getByRole('group', { name: 'SDK' }).contains(sdk())).toBe(true);
    expect(cli().getAttribute('aria-pressed')).toBe('true');
    expect(sdk().getAttribute('aria-pressed')).toBe('false');
    await waitFor(() => expect(start().disabled).toBe(false));

    fireEvent.click(sdk());
    expect(cli().getAttribute('aria-pressed')).toBe('false');
    expect(sdk().getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => expect(start().disabled).toBe(false));
    expect(invoke).toHaveBeenLastCalledWith('harness:models', expect.objectContaining({ harness: 'pi', piRuntime: 'sdk' }));
    fireEvent.click(start());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:create', expect.objectContaining({
      config: expect.objectContaining({ harness: 'pi', piRuntime: 'sdk' }),
    })));
    expect(invoke).not.toHaveBeenCalledWith('settings:update', expect.objectContaining({ pi: expect.anything() }));

    dialog.unmount();
    render(<NewSessionDialog />);
    expect(cli().getAttribute('aria-pressed')).toBe('true');
    expect(sdk().getAttribute('aria-pressed')).toBe('false');
    await waitFor(() => expect(start().disabled).toBe(false));
    fireEvent.click(start());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:create', expect.objectContaining({
      config: expect.objectContaining({ harness: 'pi', piRuntime: 'cli' }),
    })));
  });

  it('resets Pi SDK back to CLI when switching folders and requests SDK-scoped first-prompt commands', async () => {
    const defaults = invoke.getMockImplementation();
    invoke.mockImplementation(async (channel: string, arg?: unknown) => channel === 'pi:firstPromptCommands'
      ? (arg && (arg as { piRuntime?: string }).piRuntime === 'sdk'
        ? [{ name: 'sdk-only-template', kind: 'prompt' }]
        : [])
      : defaults?.(channel, arg));
    useStore.setState({
      settings: {
        ...settings,
        defaultHarness: 'pi',
        folders: ['G:/project', 'G:/other-claude', 'G:/other-pi'],
        folderSessionDefaults: {
          'G:/other-claude': { harness: 'claude' },
          'G:/other-pi': { harness: 'pi' },
        },
      },
      newSessionRoot: 'G:/project',
    });
    render(<NewSessionDialog />);
    const cli = () => screen.getByRole('button', { name: 'Pi (CLI / RPC)' });
    const sdk = () => screen.getByRole('button', { name: 'Pi (SDK)' });
    const prompt = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'First prompt (optional)' });

    fireEvent.click(sdk());
    expect(sdk().getAttribute('aria-pressed')).toBe('true');
    fireEvent.change(prompt, { target: { value: '/sdk' } });
    await screen.findByRole('option', { name: /sdk-only-template/ });
    expect(invoke).toHaveBeenCalledWith('pi:firstPromptCommands', { piRuntime: 'sdk' });

    act(() => { useStore.setState({ newSessionRoot: 'G:/other-claude' }); });
    act(() => { useStore.setState({ newSessionRoot: 'G:/other-pi' }); });
    await waitFor(() => expect(cli().getAttribute('aria-pressed')).toBe('true'));
    expect(sdk().getAttribute('aria-pressed')).toBe('false');
  });

  it.each(['codex', 'codex-exec', 'cursor', 'acp'] as const)('labels %s additions as first-message session instructions and submits them', async (harness) => {
    useStore.setState({ settings: { ...settings, defaultHarness: harness } });
    render(<NewSessionDialog />);
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    const editor = screen.getByRole('textbox', { name: /^Session instructions/ });
    expect(screen.queryByText('Append to system prompt')).toBeNull();
    expect(screen.getByText("Sent with the first message; does not replace the harness's own system prompt.")).toBeTruthy();
    fireEvent.change(editor, { target: { value: '  Session guidance.  ' } });
    const start = screen.getByTitle('Start from the prompt area with Enter') as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:create', expect.objectContaining({
      config: expect.objectContaining({ harness, appendSystemPrompt: 'Session guidance.' })
    })));
    expect(invoke.mock.calls.filter(([channel]) => channel === 'sessions:create')).toHaveLength(1);
  });

  it.each(['pi', 'claude'] as const)('keeps the supported system-prompt label for %s', async (harness) => {
    useStore.setState({ settings: { ...settings, defaultHarness: harness } });
    render(<NewSessionDialog />);
    fireEvent.click(screen.getByRole('button', { name: 'Advanced' }));
    expect(screen.getByRole('textbox', { name: 'Append to system prompt' })).toBeTruthy();
    expect(screen.queryByText("Sent with the first message; does not replace the harness's own system prompt.")).toBeNull();
    await waitFor(() => expect((screen.getByTitle('Start from the prompt area with Enter') as HTMLButtonElement).disabled).toBe(false));
  });

  it('starts from the first prompt on Enter and keeps Shift+Enter for newlines', async () => {
    render(<NewSessionDialog />);
    // Starting waits for the model list and the folder's git probe; Enter is inert until then.
    const start = screen.getByTitle('Start from the prompt area with Enter') as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(invoke).toHaveBeenCalledWith('harness:models', expect.anything());

    const prompt = screen.getByPlaceholderText('What should the agent do?');
    fireEvent.change(prompt, { target: { value: 'Fix the flaky test' } });
    fireEvent.keyDown(prompt, { key: 'Enter', shiftKey: true });
    expect(invoke).not.toHaveBeenCalledWith('sessions:create', expect.anything());

    fireEvent.keyDown(prompt, { key: 'Enter' });
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        'sessions:create',
        expect.objectContaining({ initialPrompt: 'Fix the flaky test' }),
      ),
    );
  });

  it('completes a reviewed Shared skill without creating a session until the user starts', async () => {
    const skill = { name: 'verify-change', revision: 'a'.repeat(64), description: 'Check the change', reviewed: true };
    const defaults = invoke.getMockImplementation();
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'sharedSkills:list') return [skill, { ...skill, name: 'unreviewed', reviewed: false }];
      if (channel === 'sharedSkills:startSession') return createdSession;
      return defaults?.(channel);
    });
    useStore.setState({ sessions: [{ ...createdSession, harnessCommandList: [{ name: 'sibling-only' }] }] });
    render(<NewSessionDialog />);
    const prompt = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'First prompt (optional)' });
    const start = screen.getByTitle<HTMLButtonElement>('Start from the prompt area with Enter');
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.change(prompt, { target: { value: '/' } });
    expect(screen.getAllByRole('option', { name: /^\// }).map((row) => row.querySelector('.slash-name')?.textContent)).toEqual(['/skill']);
    fireEvent.keyDown(prompt, { key: 'Tab' });
    expect(prompt.value).toBe('/skill ');
    fireEvent.change(prompt, { target: { value: '/skill ver' } });
    await screen.findByRole('option', { name: /verify-change/ });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(prompt.value).toBe('/skill verify-change ');
    expect(invoke.mock.calls.filter(([name]) => /^(sessions:create|sharedSkills:startSession)$/.test(name))).toEqual([]);

    const typed = '/skill verify-change   check it\nwith spacing. ';
    fireEvent.change(prompt, { target: { value: typed } });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sharedSkills:startSession', expect.objectContaining({ initialPrompt: typed, revision: skill.revision })));
    expect(invoke.mock.calls.filter(([name]) => /^(sessions:create|sharedSkills:startSession)$/.test(name))).toHaveLength(1);
  });

  it('selects a local Pi prompt template without sending until Start', async () => {
    const defaults = invoke.getMockImplementation();
    invoke.mockImplementation(async (channel: string) => channel === 'pi:firstPromptCommands'
      ? [{ name: 'review-fixture', kind: 'prompt', description: 'Review the fixture' }]
      : defaults?.(channel));
    useStore.setState({ settings: { ...settings, defaultHarness: 'pi' } });
    render(<NewSessionDialog />);
    const prompt = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'First prompt (optional)' });
    const start = screen.getByTitle<HTMLButtonElement>('Start from the prompt area with Enter');
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(invoke).not.toHaveBeenCalledWith('pi:firstPromptCommands', undefined);
    fireEvent.change(prompt, { target: { value: '/rev' } });
    await screen.findByRole('option', { name: /review-fixture/ });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    expect(prompt.value).toBe('/review-fixture ');
    expect(invoke).not.toHaveBeenCalledWith('sessions:create', expect.anything());
    fireEvent.change(prompt, { target: { value: '/review-fixture tile' } });
    fireEvent.keyDown(prompt, { key: 'Enter' });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:create', expect.objectContaining({
      config: expect.objectContaining({ harness: 'pi', projectRoot: 'G:/project' }), initialPrompt: '/review-fixture tile'
    })));
    expect(invoke).not.toHaveBeenCalledWith('sharedSkills:startSession', expect.anything());
  });

  it.each([
    ['/skill:pdf extract page two', '/skill:pdf extract page two'],
    ['//usage run the harness version', '/usage run the harness version'],
    ['// ordinary code comment', '// ordinary code comment']
  ])('keeps typed harness prompt %s on the ordinary first-turn path', async (typed, initialPrompt) => {
    render(<NewSessionDialog />);
    const prompt = screen.getByRole('textbox', { name: 'First prompt (optional)' });
    const start = screen.getByTitle<HTMLButtonElement>('Start from the prompt area with Enter');
    await waitFor(() => expect(start.disabled).toBe(false));
    fireEvent.change(prompt, { target: { value: '/usage' } });
    fireEvent.click(start);
    expect(invoke).not.toHaveBeenCalledWith('sessions:create', expect.anything());
    expect(useStore.getState().toast).toHaveBeenCalledWith(expect.stringContaining('after the session starts'), 'info');
    fireEvent.change(prompt, { target: { value: '/unlisted' } });
    expect(screen.getByRole('note').textContent).toContain('You can still type a native invocation.');
    fireEvent.change(prompt, { target: { value: typed } });
    fireEvent.click(start);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:create', expect.objectContaining({ initialPrompt })));
  });

  it('puts focus in the first prompt when it opens, not in the model search', async () => {
    render(<NewSessionDialog />);
    const prompt = screen.getByRole('textbox', { name: 'First prompt (optional)' });
    expect(document.activeElement).toBe(prompt);
    // Still there once the model list has loaded and every mount effect has run.
    await waitFor(() => expect((screen.getByTitle('Start from the prompt area with Enter') as HTMLButtonElement).disabled).toBe(false));
    expect(document.activeElement).toBe(prompt);
  });

  it('heads Fast mode like the selects beside it, with the switch under the heading', () => {
    render(<NewSessionDialog />);
    const group = screen.getByRole('group', { name: 'Fast mode' });
    const toggle = screen.getByRole('checkbox', { name: 'Fast mode' });
    const heading = group.querySelector(':scope > .field-label');
    expect(heading?.textContent).toBe('Fast mode');
    expect(heading!.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(group.querySelector('.toggle-label')).toBeNull();
  });

  it('requires a replacement choice for a retired default, including when selecting Pi', async () => {
    useStore.setState({ settings: { ...settings, defaultHarness: 'native' } } as never);
    render(<NewSessionDialog />);
    expect(screen.getByText(/Native loop is retired/)).toBeTruthy();
    expect(document.querySelector('.harness-card.active')).toBeNull();
    expect(screen.getByRole('button', { name: /Start session/ }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Pi (CLI / RPC)' }));
    await waitFor(() => expect(screen.queryByText(/Native loop is retired/)).toBeNull());
  });

  it('groups every harness by integration type with SDK first and keeps status separate', () => {
    useStore.setState({
      settings: { ...settings, acpAgents: [{ id: 'dsh', name: 'DeepSeek Harness (dsh)', command: 'dsh', args: ['--profile', 'acp'] }] },
      availability: {
        claude: { available: true, authenticated: true, authMethod: 'subscription' },
        native: { available: true },
      },
    } as never);
    render(<NewSessionDialog />);
    const groups = screen.getAllByRole('group', { name: /^(SDK|CLI \/ RPC|ACP|Built-in)$/ });
    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual(['SDK', 'CLI / RPC', 'ACP']);
    expect(groups.map((group) => [...group.querySelectorAll('.harness-card-name')].map((name) => name.textContent))).toEqual([
      ['Pi', 'Claude Code', 'Codex Exec', 'Cursor'],
      ['Pi', 'Codex App Server'],
      ['FreeHand', 'Vocs Harness', 'Google Antigravity', 'ACP Agent'],
    ]);
    for (const card of document.querySelectorAll('.harness-card')) {
      expect([...card.children].map((c) => c.className)).toEqual(['harness-card-name', 'harness-card-status']);
    }
    const claude = screen.getByRole('button', { name: 'Claude Code (SDK)', description: 'Ready' });
    expect(claude.querySelector('.harness-card-status .badge')?.textContent).toBe('Ready');
    expect(screen.getByRole('button', { name: 'Pi (SDK)', description: 'Checking…' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pi (CLI / RPC)', description: 'Checking…' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Vocs Code Native/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Google Antigravity (ACP)' }));
    expect(screen.queryByRole('combobox', { name: /^ACP agent\b/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'ACP Agent (ACP)' }));
    expect(screen.getByRole('option', { name: 'DeepSeek Harness (dsh)' })).toBeTruthy();
  });

  it('shows Enter as the start shortcut', () => {
    render(<NewSessionDialog />);
    const start = screen.getByTitle('Start from the prompt area with Enter');
    expect(start.textContent).toContain('↵');
    expect(start.textContent).not.toContain('Ctrl');
  });

  it('opens on the model Claude recommends and saves that version, not the moving default', async () => {
    // What Claude Code reports for a login, through the real mapping rather than an IPC fixture.
    const models = claudeSdkCatalog([
      { value: 'default', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'Default (recommended)', description: 'Opus 5.5 with 1M context · Best for everyday, complex tasks' },
      { value: 'opus[1m]', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'Opus (1M context)', description: 'Opus 5.5 with 1M context · Best for everyday, complex tasks' },
      { value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: 'Sonnet 5 · Efficient for routine tasks' },
    ]);
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'harness:models') return { models };
      if (channel === 'sessions:create') return createdSession;
      if (channel === 'git:folderIsRepo') return { isRepo: true };
      return {};
    });
    render(<NewSessionDialog />);
    const start = screen.getByTitle('Start from the prompt area with Enter') as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));

    const recommended = screen.getByTitle('anthropic/claude-opus-5-5[1m]').closest('button')!;
    expect(recommended.getAttribute('aria-pressed')).toBe('true');
    expect(recommended.textContent).toContain('Opus 5.5 with 1M context (recommended)');
    // The `[1m]` row carries the window it names instead of reading "unknown" — the recommended
    // model's context was the one thing only the static fallback used to know.
    expect(recommended.textContent).toContain('Context 1.00M');
    expect(screen.queryByTitle('anthropic/default')).toBeNull();
    fireEvent.click(start);

    const pinned = { provider: 'anthropic', model: 'claude-opus-5-5[1m]' };
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(
      'sessions:create',
      expect.objectContaining({ config: expect.objectContaining({ model: pinned }) }),
    ));
    expect(invoke).toHaveBeenCalledWith('settings:update', expect.objectContaining({
      defaultModelByHarness: { claude: pinned },
      folderSessionDefaults: {
        'G:/project': expect.objectContaining({ modelByHarness: { claude: pinned } }),
      },
    }));
  });

  it.each([
    { provider: 'anthropic', model: 'claude-opus-5-5' },
    { provider: 'anthropic', model: 'claude-opus-5-5[1m]' },
    { provider: 'custom-anthropic', model: 'claude-opus-5-5' },
  ])('deduplicates normalized Claude rows and remembers the explicit $provider/$model selection', async (selected) => {
    const catalogSettings: AppSettings = {
      ...settings,
      providers: [{
        id: 'custom-anthropic',
        kind: 'anthropic',
        name: 'Custom Anthropic gateway',
        baseUrl: 'https://gateway.example.test',
        enabled: true,
        hasApiKey: true,
        models: [{ id: 'claude-opus-5-5', provider: 'custom-anthropic', displayName: 'Gateway Opus 5.5' }],
      }],
    };
    // The recommended default, aliases and explicit SDK entries resolve to the same canonical ids.
    // Exercise the real mapping and catalog merge rather than supplying a pre-deduplicated IPC fixture.
    const models = mergeClaudeCatalog(claudeSdkCatalog([
      { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default (recommended)', description: 'Opus 5.5 · Best for everyday, complex tasks' },
      { value: 'opus', resolvedModel: 'claude-opus-5-5', displayName: 'Opus', description: 'Opus 5.5 · Best for everyday, complex tasks' },
      { value: 'claude-opus-5-5', resolvedModel: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', description: 'Claude Opus 5.5' },
      { value: 'opus[1m]', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'Opus (1M context)', description: 'Opus 5.5 with 1M context · Best for long sessions' },
    ]), catalogSettings);
    useStore.setState({ settings: catalogSettings });
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'harness:models') return { models };
      if (channel === 'sessions:create') return createdSession;
      if (channel === 'git:folderIsRepo') return { isRepo: true };
      return {};
    });
    render(<NewSessionDialog />);
    const start = screen.getByTitle('Start from the prompt area with Enter') as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));

    const titles = ['anthropic/claude-opus-5-5', 'anthropic/claude-opus-5-5[1m]', 'custom-anthropic/claude-opus-5-5'];
    const expectUniqueRows = () => {
      expect(screen.getAllByRole('button', { name: /^(anthropic|custom-anthropic)\// })).toHaveLength(titles.length);
      for (const title of titles) expect(screen.getAllByTitle(title)).toHaveLength(1);
    };
    const buttonFor = (title: string) => screen.getByTitle(title).closest('button')!;
    const pressed = () => titles.filter((title) => buttonFor(title).getAttribute('aria-pressed') === 'true');
    expectUniqueRows();
    // Claude's recommendation opens selected, under the concrete id it resolves to.
    expect(pressed()).toEqual(['anthropic/claude-opus-5-5']);

    const selectedTitle = `${selected.provider}/${selected.model}`;
    fireEvent.click(buttonFor(selectedTitle));
    expectUniqueRows();
    expect(pressed()).toEqual([selectedTitle]);
    fireEvent.click(start);

    await waitFor(() => expect(invoke).toHaveBeenCalledWith(
      'sessions:create',
      expect.objectContaining({ config: expect.objectContaining({ model: selected }) }),
    ));
    expect(invoke.mock.calls.filter(([channel]) => channel === 'sessions:create')).toHaveLength(1);
    expect(invoke).toHaveBeenCalledWith('settings:update', expect.objectContaining({
      defaultModelByHarness: { claude: selected },
      folderSessionDefaults: {
        'G:/project': expect.objectContaining({ modelByHarness: { claude: selected } }),
      },
    }));
  });

  it('does not offer an unlisted model id typed into the model search', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'harness:models') return { models: [{ id: 'claude-sonnet-5', provider: 'anthropic', displayName: 'Claude Sonnet 5' }] };
      if (channel === 'sessions:create') return createdSession;
      if (channel === 'git:folderIsRepo') return { isRepo: true };
      return {};
    });
    render(<NewSessionDialog />);
    // The catalog's first model becomes the selection; typing must not add a custom row alongside it.
    await screen.findByRole('button', { name: /Claude Sonnet 5/ });

    fireEvent.change(screen.getByRole('textbox', { name: 'Search models' }), { target: { value: 'glm-4.6' } });
    expect(screen.queryByRole('button', { name: 'Use “glm-4.6”' })).toBeNull();

    // Starting submits the listed selection, never the typed id.
    fireEvent.click(screen.getByTitle('Start from the prompt area with Enter'));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:create', expect.anything()));
    const createCall = invoke.mock.calls.find(([channel]) => channel === 'sessions:create');
    expect((createCall?.[1] as { config?: { model?: unknown } } | undefined)?.config?.model).toEqual({ provider: 'anthropic', model: 'claude-sonnet-5' });
  });

  it('offers worktree isolation for a folder that is a git repository', async () => {
    render(<NewSessionDialog />);
    const toggle = screen.getByLabelText(/Isolate in a git worktree/) as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(screen.getByText('Work on a new branch in .vocs-code/worktrees. Your current checkout stays untouched.')).toBeTruthy();

    fireEvent.click(toggle);
    fireEvent.click(screen.getByTitle('Start from the prompt area with Enter'));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:create', expect.anything()));
    const call = invoke.mock.calls.find(([channel]) => channel === 'sessions:create');
    expect((call?.[1] as { config?: { useWorktree?: boolean } } | undefined)?.config?.useWorktree).toBe(true);
  });

  // A plain folder cannot host a worktree: `git worktree add` fails there, so creation died with
  // "Worktrees require a git repository." — including when only the remembered default asked for it.
  it('disables worktree isolation for a folder with no git repository and never asks for it', async () => {
    useStore.setState({ settings: { ...settings, folderSessionDefaults: { 'G:/project': { useWorktree: true } } } } as never);
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'harness:models') return { models: [] };
      if (channel === 'sessions:create') return createdSession;
      if (channel === 'git:folderIsRepo') return { isRepo: false };
      return {};
    });
    render(<NewSessionDialog />);

    const toggle = screen.getByLabelText(/Isolate in a git worktree/) as HTMLInputElement;
    await waitFor(() => expect(toggle.disabled).toBe(true));
    // The remembered default must not survive as a checked-but-unusable toggle.
    expect(toggle.checked).toBe(false);
    expect(screen.getByText('Unavailable — this folder is not a git repository.')).toBeTruthy();

    fireEvent.click(screen.getByTitle('Start from the prompt area with Enter'));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('sessions:create', expect.anything()));
    const call = invoke.mock.calls.find(([channel]) => channel === 'sessions:create');
    expect((call?.[1] as { config?: { useWorktree?: boolean } } | undefined)?.config?.useWorktree).toBe(false);
  });

  // The checklist replaces the model picker only when a session can't start. Anything else that needs
  // attention keeps the picker under a one-step notice, so the fix stays one click away either way.
  const sonnet = { id: 'claude-sonnet-5', provider: 'anthropic', displayName: 'Claude Sonnet 5' };
  it.each([
    { name: 'a signed-in harness with a model catalog', harness: 'claude', availability: { available: true, authenticated: true, authMethod: 'subscription' }, catalog: { models: [sonnet] }, card: 'Ready', mode: 'none', action: undefined },
    { name: 'FreeHand with a connected account', harness: 'freehand', availability: { available: true, authenticated: true }, catalog: { models: [sonnet] }, card: 'Ready', mode: 'none', action: undefined },
    { name: 'a harness whose sign-in cannot be verified but lists models', harness: 'claude', availability: { available: true, authenticated: 'unknown' }, catalog: { models: [sonnet] }, card: 'Sign-in unconfirmed', mode: 'notice', action: 'Sign in with Claude' },
    { name: 'a failed discovery with a saved catalog', harness: 'claude', availability: { available: true, authenticated: true }, catalog: { models: [sonnet], error: 'Claude model discovery failed; showing the saved catalog.' }, card: 'Models unverified', mode: 'notice', action: 'Retry' },
    { name: 'a signed-out harness whose API route still lists models', harness: 'claude', availability: { available: true, authenticated: false }, catalog: { models: [sonnet] }, card: 'Needs sign-in', mode: 'notice', action: 'Sign in with Claude' },
    { name: 'a missing runtime', harness: 'codex', availability: { available: false, detail: 'codex not found.' }, catalog: { models: [] }, card: 'Needs install', mode: 'checklist', action: 'Install Codex App Server' },
    { name: 'a pinned runtime path that fails', harness: 'codex', availability: { available: false, detail: 'codex not found.', source: 'settings' }, catalog: { models: [] }, card: 'Needs install', mode: 'checklist', action: 'Check the path', pinned: true },
    { name: 'a signed-out FreeHand installation', harness: 'freehand', availability: { available: true, authenticated: false }, catalog: { models: [] }, card: 'Needs sign-in', mode: 'checklist', action: 'Connect FreeHand' },
    { name: 'a signed-out harness whose failed discovery still lists another route', harness: 'claude', availability: { available: true, authenticated: false }, catalog: { models: [sonnet], error: 'Claude model discovery failed; showing the saved catalog.' }, card: 'Needs sign-in', mode: 'notice', action: 'Sign in with Claude' },
  ])('offers the next setup step in place: $name', async ({ harness, availability, catalog, card, mode, action, pinned }) => {
    const openOnboarding = vi.fn();
    const binaries = pinned ? { codex: 'C:/missing/codex.exe' } : {};
    useStore.setState({ settings: { ...settings, defaultHarness: harness, binaries }, availability: { [harness]: availability }, openOnboarding } as never);
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'harness:models') return catalog;
      if (channel === 'git:folderIsRepo') return { isRepo: true };
      if (channel === 'harness:login') return { ok: true };
      if (channel === 'harness:install') return { ok: true, log: '' };
      return {};
    });
    render(<NewSessionDialog />);
    const start = screen.getByTitle('Start from the prompt area with Enter') as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));
    expect(invoke).toHaveBeenCalledWith('harness:models', expect.objectContaining({ harness }));

    const selected = document.querySelector('.harness-card.active')!;
    await waitFor(() => expect(selected.querySelector('.badge')?.textContent).toBe(card));
    const region = screen.queryByRole('region', { name: /setup$/ });
    expect(region ? (region.classList.contains('setup-notice') ? 'notice' : 'checklist') : 'none').toBe(mode);
    // The picker stays whenever models are listed; only a session that can't start loses it.
    expect(!!screen.queryByPlaceholderText('Search models…')).toBe(mode !== 'checklist');
    if (!action) return;
    fireEvent.click(within(region!).getByRole('button', { name: action }));
    if (harness === 'freehand' || action.startsWith('Sign in')) await waitFor(() => expect(invoke).toHaveBeenCalledWith('harness:login', { harness }));
    else if (action === 'Retry') await waitFor(() => expect(invoke.mock.calls.filter(([c]) => c === 'harness:models').length).toBeGreaterThan(1));
    else if (pinned) {
      // A pinned path is fixed in place, not by installing a copy the pin would still override.
      expect((within(region!).getByRole('textbox', { name: 'Codex App Server path' }) as HTMLInputElement).value).toBe('C:/missing/codex.exe');
      expect(invoke).not.toHaveBeenCalledWith('harness:install', expect.anything());
    } else await waitFor(() => expect(invoke).toHaveBeenCalledWith('harness:install', { id: 'codex' }));
  });

  it('changes the Pi SDK path in place without closing the dialog or losing the draft', async () => {
    const update = vi.fn(async (patch: Partial<AppSettings>) => ({ ...settings, ...patch }));
    useStore.setState({
      settings: { ...settings, pi: { extraArgs: [], sdkPath: 'C:/old/pi' } },
      availability: { pi: { available: true, authenticated: true, piSdk: { compatible: false, required: PI_SDK_COMPATIBLE_VERSION, source: 'settings', path: 'C:/old/pi' } } },
      refreshAvailability: vi.fn(async () => undefined),
    } as never);
    invoke.mockImplementation(async (channel: string, req?: Partial<AppSettings>) => {
      if (channel === 'settings:update') return update(req as Partial<AppSettings>);
      if (channel === 'harness:models') return { models: [] };
      if (channel === 'git:folderIsRepo') return { isRepo: true };
      return {};
    });
    render(<NewSessionDialog />);
    fireEvent.change(screen.getByRole('textbox', { name: 'First prompt (optional)' }), { target: { value: 'keep me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pi (SDK)' }));
    const checklist = await screen.findByRole('region', { name: 'Pi SDK setup' });
    expect(within(checklist).getByText(/path in Settings isn’t a Pi SDK install.*clears that path/)).toBeTruthy();
    fireEvent.click(within(checklist).getByRole('button', { name: 'Use a different installation…' }));
    const field = within(checklist).getByRole('textbox', { name: 'Pi SDK path' }) as HTMLInputElement;
    expect(field.value).toBe('C:/old/pi');
    fireEvent.change(field, { target: { value: 'C:/new/pi' } });
    fireEvent.blur(field);
    await waitFor(() => expect(update).toHaveBeenCalledWith({ pi: { extraArgs: [], sdkPath: 'C:/new/pi' } }));
    expect(useStore.getState().openNewSession).not.toHaveBeenCalled();
    expect((screen.getByRole('textbox', { name: 'First prompt (optional)' }) as HTMLTextAreaElement).value).toBe('keep me');
  });

  it('installs the pinned Pi SDK from the checklist and reloads the SDK catalog without a restart', async () => {
    let installed = false;
    const piSdk = (): PiSdkInstallStatus => installed
      ? { compatible: true, required: PI_SDK_COMPATIBLE_VERSION, version: PI_SDK_COMPATIBLE_VERSION, source: 'app-runtime' }
      : { compatible: false, required: PI_SDK_COMPATIBLE_VERSION, version: '0.85.1', source: 'pi' };
    const pi = () => ({ available: true, version: '0.85.1', authenticated: true, piSdk: piSdk() });
    useStore.setState({ availability: { pi: pi() }, refreshAvailability: async () => useStore.setState({ availability: { pi: pi() } }) } as never);
    invoke.mockImplementation(async (channel: string, req?: { piRuntime?: string }) => {
      if (channel === 'harness:install') { installed = true; return { ok: true, log: 'added 1 package' }; }
      if (channel === 'harness:models' && req?.piRuntime === 'sdk') return installed ? { models: [sonnet] } : { models: [], error: `The selected installation does not provide the supported Pi ${PI_SDK_COMPATIBLE_VERSION} SDK.` };
      if (channel === 'harness:models') return { models: [sonnet] };
      if (channel === 'git:folderIsRepo') return { isRepo: true };
      return {};
    });
    render(<NewSessionDialog />);
    fireEvent.click(screen.getByRole('button', { name: 'Pi (SDK)' }));
    const checklist = await screen.findByRole('region', { name: 'Pi SDK setup' });
    expect(within(checklist).getByText(new RegExp(String.raw`Your Pi is 0\.85\.1; Pi SDK mode needs ${PI_SDK_COMPATIBLE_VERSION.replaceAll('.', '\\.')}`))).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pi (SDK)', description: 'Needs install' })).toBeTruthy();
    fireEvent.click(within(checklist).getByRole('button', { name: `Install Pi SDK ${PI_SDK_COMPATIBLE_VERSION}` }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('harness:install', { id: 'pi-sdk' }));
    await waitFor(() => expect(screen.queryByRole('region', { name: 'Pi SDK setup' })).toBeNull());
    expect(await screen.findByPlaceholderText('Search models…')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Pi (SDK)', description: 'Ready' })).toBeTruthy();
  });

  const fileDrag = (files: File[], folders: string[] = []) => ({
    dataTransfer: {
      types: ['Files'],
      files,
      items: files.map((f) => ({ kind: 'file', webkitGetAsEntry: () => ({ isDirectory: folders.includes(f.name) }) })),
      dropEffect: 'none',
    },
  });

  it('dictates into the first prompt at the caret via mic button and Ctrl+Shift+Space without starting the session', async () => {
    render(<NewSessionDialog />);
    const prompt = screen.getByRole('textbox', { name: 'First prompt (optional)' }) as HTMLTextAreaElement;
    const mic = screen.getByTestId('dictation-mic');

    fireEvent.change(prompt, { target: { value: 'Fix the' } });
    prompt.setSelectionRange(7, 7);

    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    expect(screen.getByTestId('dictation-clock').textContent).toBe('0:00');

    fireEvent.click(mic);
    await waitFor(() => expect(prompt.value).toBe('Fix the voice prompt'));
    expect(invoke).toHaveBeenCalledWith('dictation:transcribe', { audio: btoa('RIFF\x01\x02\x03') });
    expect(invoke).not.toHaveBeenCalledWith('sessions:create', expect.anything());

    fireEvent.keyDown(prompt, { code: 'Space', key: ' ', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.keyDown(prompt, { code: 'Space', key: ' ', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(prompt.value).toBe('Fix the voice prompt voice prompt'));
    expect(startRecording).toHaveBeenCalledTimes(2);
  });

  it('finalizes live dictation before creating a session and preserves the prompt if creation fails', async () => {
    vi.useFakeTimers();
    try {
      useStore.setState({ settings: { ...settings, dictation: { ...DEFAULT_DICTATION, engine: 'local', live: true } } } as never);
      let endSample = 0;
      startRecording.mockImplementationOnce(async () => ({
        level: () => 0.5,
        slice: () => ({ wav: new Uint8Array([82, 73, 70, 70, 9, 9]), endSample, trailingSilenceMs: 0 }),
        hasSpeechSince: () => true,
        stop: vi.fn(async () => new Uint8Array([82, 73, 70, 70, 9, 9])),
        cancel: vi.fn()
      }));
      const replies = ['first half', 'first half and tail'];
      const baseImpl = invoke.getMockImplementation()!;
      invoke.mockImplementation(async (channel: string, req?: unknown) => {
        if (channel === 'dictation:transcribe') return { text: replies.shift() ?? 'first half and tail', engine: 'local', ms: 5 };
        if (channel === 'sessions:create') throw new Error('disk full');
        return baseImpl(channel, req);
      });

      render(<NewSessionDialog />);
      const prompt = screen.getByRole('textbox', { name: 'First prompt (optional)' }) as HTMLTextAreaElement;
      const mic = screen.getByTestId('dictation-mic');
      const start = screen.getByTitle('Start from the prompt area with Enter') as HTMLButtonElement;
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(start.disabled).toBe(false);

      fireEvent.change(prompt, { target: { value: 'Plan:' } });
      prompt.setSelectionRange(5, 5);
      fireEvent.click(mic);
      await act(async () => { await Promise.resolve(); });

      endSample = 16_000;
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(prompt.value).toBe('Plan: first half');

      // Pressing Enter while still live-recording finishes the tail before calling sessions:create
      // and keeps the full prompt intact when creation fails.
      endSample = 32_000;
      fireEvent.keyDown(prompt, { key: 'Enter' });
      await act(async () => {
        for (let i = 0; i < 8; i++) await Promise.resolve();
      });
      expect(invoke).toHaveBeenCalledWith('sessions:create', expect.objectContaining({ initialPrompt: 'Plan: first half and tail' }));
      expect(prompt.value).toBe('Plan: first half and tail');
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes the dialog when switching to local dictation opens Settings -> Voice for a missing model', async () => {
    const openNewSession = vi.fn();
    useStore.setState({
      settings: { ...settings, dictation: { ...DEFAULT_DICTATION, engine: 'cloud' } },
      openNewSession,
    } as never);
    render(<NewSessionDialog />);

    fireEvent.click(screen.getByRole('button', { name: 'Prompt options' }));
    const engine = screen.getByTestId('dictation-engine');
    expect(engine.textContent).toBe('Voice: Cloud');

    await act(async () => {
      fireEvent.click(engine);
    });
    expect(invoke).toHaveBeenCalledWith('settings:update', { dictation: { ...DEFAULT_DICTATION, engine: 'local' } });
    await waitFor(() => expect(useStore.getState().view).toBe('settings'));
    expect(openNewSession).toHaveBeenCalledWith(false);
  });

  it('attaches files and images dropped anywhere on the dialog and sends them on start', async () => {
    render(<NewSessionDialog />);
    const dialog = screen.getByRole('dialog');
    const prompt = screen.getByRole('textbox', { name: 'First prompt (optional)' }) as HTMLTextAreaElement;
    const start = screen.getByTitle('Start from the prompt area with Enter') as HTMLButtonElement;
    await waitFor(() => expect(start.disabled).toBe(false));

    const notes = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const shot = new File(['pngdata'], 'shot.png', { type: 'image/png' });
    const over = fileDrag([notes, shot]);
    fireEvent.dragOver(dialog, over);
    expect(over.dataTransfer.dropEffect).toBe('copy');
    expect(screen.getByTestId('file-drop-overlay')).toBeTruthy();
    expect(dialog.querySelector('.ns-prompt-box')?.classList.contains('is-drag-over')).toBe(true);

    fireEvent.drop(dialog, fileDrag([notes, shot]));
    await screen.findByText('notes.txt');
    await waitFor(() => expect(dialog.querySelector('.attachment img')).toBeTruthy());
    expect(screen.queryByTestId('file-drop-overlay')).toBeNull();
    expect(document.activeElement).toBe(prompt);

    fireEvent.change(prompt, { target: { value: 'Inspect these' } });
    fireEvent.click(start);
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        'sessions:create',
        expect.objectContaining({
          initialPrompt: 'Inspect these',
          initialImages: [{ name: 'shot.png', mimeType: 'image/png', data: btoa('pngdata') }],
          initialFiles: [{ name: 'notes.txt', mimeType: 'text/plain', data: btoa('hello') }],
        }),
      ),
    );
  });

  it('refuses a dropped folder with an error toast while attaching sibling files', async () => {
    const toast = vi.fn();
    useStore.setState({ toast } as never);
    render(<NewSessionDialog />);
    const dialog = screen.getByRole('dialog');

    fireEvent.drop(
      dialog,
      fileDrag([new File([], 'src'), new File(['ok'], 'ok.txt', { type: 'text/plain' })], ['src']),
    );
    await screen.findByText('ok.txt');
    expect(dialog.querySelectorAll('.file-attachment')).toHaveLength(1);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('src is a folder'), 'error');
  });

  it('shows the Composer vision warning for a text-only model and lets the user override it', async () => {
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'harness:models') return { models: [{ id: 'text-only-1', provider: 'deepseek', displayName: 'DeepSeek Text', supportsImages: false }] };
      if (channel === 'git:folderIsRepo') return { isRepo: true };
      return {};
    });
    render(<NewSessionDialog />);
    await screen.findByRole('button', { name: /DeepSeek Text/ });

    const dialog = screen.getByRole('dialog');
    fireEvent.drop(dialog, fileDrag([new File(['png'], 'screen.png', { type: 'image/png' })]));
    await screen.findByText(/is listed as text-only/);

    fireEvent.click(screen.getByRole('button', { name: 'It does accept images' }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('models:setOverride', { provider: 'deepseek', model: 'text-only-1', supportsImages: true }),
    );
    await waitFor(() => expect(screen.queryByText(/is listed as text-only/)).toBeNull());
  });
});
