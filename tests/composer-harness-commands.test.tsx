/** The composer offers each harness's own slash commands beside the app's, and routes a picked one
 *  to the harness: `/name` verbatim, `//name` for a harness command an app command shadows. */
/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.fn(async (_channel: string, _payload?: unknown) => ({ ok: true }) as unknown);
(window as unknown as { harness: unknown }).harness = {
  platform: 'win32',
  invoke: invokeMock,
  on: vi.fn().mockReturnValue(() => undefined)
};

import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { Composer } from '../src/renderer/src/components/Composer';
import { useStore } from '../src/renderer/src/store';
import type { HarnessId, SessionMeta, TranscriptItem } from '../src/shared/types';
import type { HarnessCommand } from '../src/shared/harness-commands';

const CLAUDE_COMMANDS: HarnessCommand[] = [
  { name: 'review', description: 'Review a pull request', argumentHint: '[pr]', kind: 'command' },
  { name: 'security-review', description: 'Security review', kind: 'command' },
  { name: 'deploy', description: 'Ship it', argumentHint: '<env>', kind: 'skill' },
  { name: 'pr', description: 'My own PR skill', kind: 'skill' },
  { name: 'compact', description: 'Compact', kind: 'command' }
];

function session(id: string, harness: HarnessId, extra: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id, title: 't', createdAt: 0, updatedAt: 0, cwd: '/repo', status: 'idle', harnessRef: {},
    config: { harness, projectRoot: '/repo', permissionMode: 'ask' },
    usage: { costUsd: 0, inputTokens: 0, outputTokens: 0, turns: 0 },
    ...extra
  } as SessionMeta;
}

function mount(s: SessionMeta) {
  useStore.setState({ sessions: [...useStore.getState().sessions.filter((x) => x.id !== s.id), s] });
  const { container } = render(<Composer session={s} />);
  const ta = container.querySelector('textarea') as HTMLTextAreaElement;
  return {
    ta,
    type: (value: string) => fireEvent.change(ta, { target: { value } }),
    key: (key: string) => fireEvent.keyDown(ta, { key }),
    rows: () => [...container.querySelectorAll('.slash-item')].map((el) => `${el.getAttribute('data-source')}:${el.querySelector('.slash-name')?.textContent}`),
    sections: () => [...container.querySelectorAll('.slash-section')].map((el) => el.textContent),
    note: () => container.querySelector('.slash-note')?.textContent ?? null
  };
}

const sent = () => invokeMock.mock.calls.filter((c) => c[0] === 'sessions:send').map((c) => (c[1] as { input: { text: string } }).input.text);

beforeEach(() => {
  invokeMock.mockClear();
  useStore.setState({ sessions: [], transcripts: {}, toasts: [], drafts: {} });
});
afterEach(cleanup);

it('keeps the exact draft and shows recovery when a job was archived before send', async () => {
  const c = mount(session('s1', 'claude'));
  const draft = '  Follow up on this change\n';
  const message = 'This job is archived. Start a new job from the bot chat.';
  c.type(draft);
  invokeMock.mockRejectedValueOnce(new Error(message));
  c.key('Enter');
  await waitFor(() => expect(JSON.stringify(useStore.getState().toasts)).toContain(message));
  expect(c.ta.value).toBe(draft);
  expect(sent()).toHaveLength(1);
});

describe('composer harness commands', () => {
  it('lists the harness’s own commands under its name — first on a bare /, after the app’s once typing — with names that carry - and :', () => {
    const c = mount(session('s1', 'claude', { harnessCommandList: CLAUDE_COMMANDS }));
    c.type('/');
    expect(c.sections()).toEqual(['Claude Agent SDK', 'Vocs Code']);
    // compact is not listed twice: the app's /compact already asks Claude to compact.
    expect(c.rows().filter((r) => r.startsWith('harness:'))).toEqual(['harness:/review', 'harness:/security-review', 'harness:/deploy', 'harness://pr']);
    c.type('/security-r');
    expect(c.rows()).toEqual(['harness:/security-review']);
    c.type('/p');
    expect(c.sections()).toEqual(['Vocs Code', 'Claude Agent SDK']);
    expect(c.rows()[0]).toBe('app:/pr');
  });

  it('Enter on a partial name completes the highlighted command instead of sending it', () => {
    const c = mount(session('s1', 'claude', { harnessCommandList: CLAUDE_COMMANDS }));
    c.type('/rev');
    c.key('Enter');
    expect(c.ta.value).toBe('/review ');
    expect(sent()).toEqual([]);
  });

  it('sends a harness command to the harness verbatim', async () => {
    const c = mount(session('s1', 'claude', { harnessCommandList: CLAUDE_COMMANDS }));
    c.type('/review 42');
    c.key('Enter');
    await waitFor(() => expect(sent()).toEqual(['/review 42']));
  });

  it('routes //pr to the harness’s own /pr, while /pr stays the app’s', async () => {
    const c = mount(session('s1', 'claude', { harnessCommandList: CLAUDE_COMMANDS }));
    c.type('/pr');
    // Picking the shadowed row puts the doubled slash in the box, so the route is visible.
    c.key('ArrowDown');
    c.key('Tab');
    expect(c.ta.value).toBe('//pr ');
    c.type('//pr draft it');
    c.key('Enter');
    await waitFor(() => expect(sent()).toEqual(['/pr draft it']));
    expect(invokeMock.mock.calls.some((call) => call[0] === 'git:pr')).toBe(false);

    c.type('/pr develop');
    c.key('Enter');
    await waitFor(() => expect(invokeMock.mock.calls.some((call) => call[0] === 'git:pr')).toBe(true));
    expect(sent()).toEqual(['/pr draft it']);
  });

  it('opens the Usage panel without sending a prompt or checking quota', async () => {
    useStore.setState({ panelTab: 'changes', panelOpen: false });
    const c = mount(session('s1', 'antigravity'));
    c.type('/usa');
    expect(c.rows()).toEqual(['app:/usage']);
    c.key('Enter');
    expect(c.ta.value).toBe('/usage ');
    c.key('Enter');
    await waitFor(() => expect(useStore.getState()).toMatchObject({ panelTab: 'usage', panelOpen: true }));
    expect(c.ta.value).toBe('');
    expect(sent()).toEqual([]);
    expect(invokeMock.mock.calls.some(([channel]) => channel.startsWith('subscriptions:'))).toBe(false);
  });

  it.each(['/USAGE', '/Usage '])('keeps %j local instead of sending it as a prompt', (input) => {
    useStore.setState({ panelTab: 'changes', panelOpen: false });
    const c = mount(session('s1', 'antigravity'));
    c.type(input);
    c.key('Enter');
    expect(useStore.getState()).toMatchObject({ panelTab: 'usage', panelOpen: true });
    expect(c.ta.value).toBe('');
    expect(sent()).toEqual([]);
  });

  it('only delegates /goal even if a saved session has different native-goal metadata', () => {
    useStore.setState({ panelTab: 'changes', panelOpen: false });
    const c = mount(session('s1', 'claude', { nativeGoal: 'usage' }));
    c.type('/usage');
    expect(c.rows()).toEqual(['app:/usage']);
    c.key('Enter');
    expect(useStore.getState()).toMatchObject({ panelTab: 'usage', panelOpen: true });
    expect(sent()).toEqual([]);
  });

  it('keeps an advertised harness /usage reachable as //usage', async () => {
    const c = mount(session('s1', 'claude', { harnessCommandList: [{ name: 'usage', kind: 'command' }] }));
    c.type('/usage');
    expect(c.rows()).toEqual(['app:/usage', 'harness://usage']);
    c.key('ArrowDown');
    c.key('Tab');
    expect(c.ta.value).toBe('//usage ');
    c.key('Enter');
    await waitFor(() => expect(sent()).toEqual(['/usage']));
  });

  it('borrows a same-project sibling’s list until its own harness has reported one', () => {
    useStore.setState({ sessions: [session('older', 'claude', { harnessCommandList: CLAUDE_COMMANDS, updatedAt: 5 }), session('other-harness', 'pi', { harnessCommandList: [{ name: 'skill:pdf', kind: 'skill' }], updatedAt: 9 })] });
    const c = mount(session('fresh', 'claude'));
    c.type('/dep');
    expect(c.rows()).toEqual(['harness:/deploy']);
    expect(c.note()).toBeNull();
  });

  it('says honestly when a harness has not reported, or cannot list, its commands', () => {
    const claude = mount(session('fresh', 'claude'));
    claude.type('/');
    expect(claude.note()).toBe("Claude Agent SDK's own commands appear here once the session has started.");
    cleanup();
    const native = mount(session('n1', 'native'));
    native.type('/');
    expect(native.note()).toBe('Native loop has no slash commands of its own; any other /text goes to the model as written.');
    cleanup();
    const cursor = mount(session('c1', 'cursor'));
    cursor.type('/');
    expect(cursor.note()).toBe('Cursor does not publish its own commands to Vocs Code; any other /text is passed to it as written.');
  });

  it('/help lists the harness’s commands in the transcript, with the // route when one is shadowed', async () => {
    const c = mount(session('s1', 'claude', { harnessCommandList: CLAUDE_COMMANDS }));
    c.type('/help');
    c.key('Enter');
    const note = () => (useStore.getState().transcripts['s1'] ?? []).find((i): i is Extract<TranscriptItem, { kind: 'info' }> => i.kind === 'info');
    await waitFor(() => expect(note()).toBeDefined());
    expect(note()!.text).toContain('Claude Agent SDK: /review /security-review /deploy //pr');
    expect(note()!.text).toContain('A doubled slash (//name)');
    expect(sent()).toEqual([]);
  });
});

/**
 * What a typed line means: the rows the popover shows, the draft Enter leaves behind, and where the line went.
 * `local` is a call or panel the app answered with; `sent` is the text the harness received.
 */
type Meaning = { line: string; rows?: string[]; draft?: string; sent?: string; local?: string; toast?: string; over?: Partial<SessionMeta> };
const ALIASED: HarnessCommand[] = [
  { name: 'review', aliases: ['cr'], kind: 'command' },
  { name: 'PR', kind: 'skill' },
  { name: 'compact', kind: 'command' },
  { name: 'goal', kind: 'command' }
];
const NATIVE = { nativeGoal: 'goal' } as const;
const BOT = { bot: { id: 'b1', role: 'chat' } } as unknown as Partial<SessionMeta>;
const MEANINGS: Meaning[] = [
  // Partial names: Enter takes the highlighted row, nothing goes out.
  { line: '/m', rows: ['app:/model', 'app:/mode', 'app:/mcp', 'app:/merge'], draft: '/model ' },
  { line: '/M', rows: ['app:/model', 'app:/mode', 'app:/mcp', 'app:/merge'], draft: '/model ' },
  { line: '/REV', rows: ['harness:/review'], draft: '/review ' },
  { line: '/c', rows: ['app:/cost', 'app:/compact', 'app:/clear', 'harness:/review'], draft: '/cost ' },
  // Harness commands and their aliases go out as typed.
  { line: '/review', rows: ['harness:/review'], sent: '/review' },
  { line: '/Review 7', sent: '/Review 7' },
  { line: '/cr', rows: ['harness:/review'], sent: '/cr' },
  { line: '/CR', rows: ['harness:/review'], sent: '/CR' },
  { line: '/unknown x', rows: [], sent: '/unknown x' },
  // App commands stay here, except where the harness owns the command.
  { line: '/diff', rows: ['app:/diff'], local: 'panel:changes' },
  { line: '/DIFF', rows: ['app:/diff'], local: 'panel:changes' },
  { line: '/compact', rows: ['app:/compact'], local: 'sessions:compact' },
  { line: '/Compact', rows: ['app:/compact'], local: 'sessions:compact' },
  { line: '//compact', sent: '/compact' },
  { line: '/pr develop', local: 'git:pr' },
  { line: '/PR develop', local: 'git:pr' },
  { line: '/pr', rows: ['app:/pr', 'harness://PR'], toast: 'Usage: /pr' },
  { line: '//pr', sent: '/pr' },
  { line: '//PR draft', sent: '/PR draft' },
  { line: '//review', sent: '//review' },
  { line: '// a comment', sent: '// a comment' },
  { line: '/goal', rows: ['app:/goal', 'harness://goal'], local: 'panel:goal', toast: 'No goal set' },
  { line: '/GOAL ship', local: 'sessions:goal + panel:goal' },
  { line: '/goal ship', over: NATIVE, sent: '/goal ship', local: 'panel:goal', toast: 'answers /goal itself' },
  { line: '/GOAL ship', over: NATIVE, sent: '/GOAL ship', local: 'panel:goal', toast: 'answers /goal itself' },
  { line: '/goal', over: NATIVE, rows: ['harness:/goal'], sent: '/goal', local: 'panel:goal', toast: 'answers /goal itself' },
  { line: '/skill', rows: ['app:/skill'], local: 'view:skills' },
  { line: '/SKILL', rows: ['app:/skill'], local: 'view:skills' },
  { line: '/skill tidy  a  b', local: 'sharedSkills:invoke /skill tidy  a  b' },
  { line: '/Skill tidy  a  b', local: 'sharedSkills:invoke /skill tidy  a  b' },
  // A bot's conversation answers fewer app commands and refuses the rest.
  { line: '/usage', over: BOT, rows: ['app:/usage'], local: 'panel:usage' },
  { line: '/diff', over: BOT, rows: [], draft: '/diff', toast: 'not in a bot’s chat' },
  { line: '/DIFF', over: BOT, rows: [], draft: '/DIFF', toast: '/diff works in a session, not in a bot’s chat' },
  { line: '/p', over: BOT, rows: ['harness://PR'], draft: '//PR ' },
  { line: '/pr', over: BOT, rows: ['harness://PR'], draft: '//PR ' },
  { line: '/skill', over: BOT, rows: [], draft: '/skill', toast: 'not in a bot’s chat' },
  { line: '/pr develop', over: BOT, draft: '/pr develop', toast: 'not in a bot’s chat' },
  { line: '//pr develop', over: BOT, sent: '/pr develop' }
];

describe('what a typed slash line means', () => {
  it.each(MEANINGS)('$line $over', async ({ line, rows, draft = '', sent: text, local, toast, over }) => {
    useStore.setState({ panelTab: 'files', view: 'session', composerHistory: {} } as never);
    invokeMock.mockImplementation(async (channel) => channel === 'sharedSkills:invoke' ? { sent: true } : { ok: true });
    const c = mount(session('s1', 'claude', { harnessCommandList: ALIASED, ...over }));
    c.type(line);
    if (rows) expect(c.rows()).toEqual(rows);
    c.key('Enter');
    await waitFor(() => expect(c.ta.value).toBe(draft));
    expect(sent()).toEqual(text === undefined ? [] : [text]);
    const answered = () => [
      ...invokeMock.mock.calls.filter(([channel]) => ['git:pr', 'sessions:compact', 'sessions:goal', 'sharedSkills:invoke'].includes(channel))
        .map(([channel, payload]) => channel === 'sharedSkills:invoke' ? `${channel} ${(payload as { text: string }).text}` : channel),
      ...(useStore.getState().panelTab === ('files' as never) ? [] : [`panel:${useStore.getState().panelTab}`]),
      ...(useStore.getState().view === 'skills' ? ['view:skills'] : [])
    ].join(' + ');
    await waitFor(() => expect(answered()).toBe(local ?? ''));
    const st = useStore.getState();
    // Up-arrow history holds what was sent, spelled as typed; an app command is not a prompt.
    const prompted = text !== undefined || local?.startsWith('sharedSkills:invoke');
    expect(st.composerHistory['s1'] ?? []).toEqual(prompted ? [line] : []);
    if (toast) expect(JSON.stringify(st.toasts)).toContain(toast);
    else expect(st.toasts).toEqual([]);
  });

  it('leaves no line of its own behind while /compact runs, or when that fails', async () => {
    // The outcome of the one before goes.
    useStore.setState({ transcripts: {} } as never);
    useStore.getState().setLocalInfo('s1', 'local-compact-s1', 'Context compacted');
    let fail: (error: Error) => void = () => undefined;
    invokeMock.mockImplementation((channel) => channel === 'sessions:compact' ? new Promise((_, reject) => { fail = reject; }) : Promise.resolve({ ok: true }));
    const c = mount(session('s1', 'claude'));
    c.type('/compact');
    c.key('Enter');
    await waitFor(() => expect(invokeMock.mock.calls.some(([channel]) => channel === 'sessions:compact')).toBe(true));
    expect(useStore.getState().transcripts['s1'] ?? []).toEqual([]);
    fail(new Error('boom'));
    await waitFor(() => expect(JSON.stringify(useStore.getState().toasts)).toContain('boom'));
    expect(useStore.getState().transcripts['s1'] ?? []).toEqual([]);
  });

  it('suggests Shared skills after /SKILL too, and picks into the plain spelling', async () => {
    invokeMock.mockImplementation(async (channel) => channel === 'sharedSkills:list' ? [{ name: 'tidy', description: 'Tidy up', revision: 'r1', reviewed: true }] : { ok: true });
    const c = mount(session('s1', 'claude'));
    c.type('/SKILL ti');
    await waitFor(() => expect(document.querySelector('[role="listbox"]')?.textContent).toContain('tidy'));
    c.key('Enter');
    expect(c.ta.value).toBe('/skill tidy ');
    expect(sent()).toEqual([]);
  });

  it.each(['/pr develop', '/PR develop'])('%s with a file attached', async (line) => {
    const c = mount(session('s1', 'claude', { harnessCommandList: ALIASED }));
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File(['x'], 'notes.txt', { type: 'text/plain' })] } });
    await waitFor(() => expect(document.body.textContent).toContain('notes.txt'));
    c.type(line);
    c.key('Enter');
    await waitFor(() => expect(JSON.stringify(useStore.getState().toasts)).toContain('App commands cannot include file attachments'));
    expect(c.ta.value).toBe(line);
    expect(document.body.textContent).toContain('notes.txt');
    expect(sent()).toEqual([]);
  });

  const APP_LINE = '/help /housekeep /doctor /model /mode /effort /goal /diff /mcp /usage /cost /compact /clear /rename /export /open /worktree /pr /merge /stop /skill';
  it.each([
    ['the app goal', {}, APP_LINE, '/review //PR //goal'],
    ['a harness goal', NATIVE, APP_LINE.replace(' /goal', ''), '/review //PR /goal'],
    ['a bot’s conversation', BOT, '/help /doctor /effort /usage /cost /compact /export /stop', '/review //PR //goal']
  ])('/help with %s', async (_name, over, app, own) => {
    const c = mount(session('s1', 'claude', { harnessCommandList: ALIASED, ...over }));
    c.type('/help');
    c.key('Enter');
    await waitFor(() => expect(useStore.getState().transcripts['s1']).toHaveLength(1));
    const lines = (useStore.getState().transcripts['s1'][0] as { text: string }).text.split('\n');
    expect(lines.slice(0, 2)).toEqual([`Vocs Code: ${app}`, `Claude Agent SDK: ${own}`]);
  });
});
