/** The bots interface against a scripted bridge: lists, cards, memory, settings, leftovers and what a bot's chat hides. */
/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotDecision, Bot, BotJob, BotsSnapshot, JobRecap } from '../src/shared/bots';
import type { AppSettings, SessionMeta, TranscriptItem } from '../src/shared/types';
import type { VerificationView } from '../src/shared/verification';

const { answers, invoke, pushes } = vi.hoisted(() => {
  const answers: Record<string, (request: any) => unknown> = {};
  const pushes = new Map<string, (payload: any) => void>();
  const invoke = vi.fn(async (channel: string, request?: unknown) => answers[channel]?.(request));
  (globalThis as unknown as { window: { harness: unknown } }).window.harness = {
    platform: 'win32', invoke, on: (channel: string, listener: (payload: any) => void) => { pushes.set(channel, listener); return () => pushes.delete(channel); }
  };
  return { answers, invoke, pushes };
});

import { Composer } from '../src/renderer/src/components/Composer';
import { Header } from '../src/renderer/src/components/Header';
import { OngoingActivityStrip } from '../src/renderer/src/components/OngoingActivityStrip';
import { RightPanel } from '../src/renderer/src/components/RightPanel';
import { SessionControls } from '../src/renderer/src/components/SessionControls';
import { Sidebar, sidebarNavModel, sidebarNavStart } from '../src/renderer/src/components/Sidebar';
import { BotDialogs } from '../src/renderer/src/components/bots/BotDialogs';
import { JobCard, JobCardById, SuggestionCard } from '../src/renderer/src/components/bots/BotCards';
import { BotDecisions } from '../src/renderer/src/components/bots/BotDecisions';
import { JobRecapList } from '../src/renderer/src/components/bots/JobRecapList';
import { Item } from '../src/renderer/src/components/transcript/Groups';
import { MergeRequestCard } from '../src/renderer/src/components/transcript/MergeRequestCard';
import { ConfirmHost } from '../src/renderer/src/components/ui';
import { GitPanelCache } from '../src/renderer/src/git-panel-cache';
import { singlePaneLayout } from '../src/renderer/src/panes';
import { useStore } from '../src/renderer/src/store';
import { connectBots, editBot, endedJobs, openJobPullRequest, reviewLeftovers, summarize, useBots } from '../src/renderer/src/store/bots';

const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 };
const session = (id: string, over: Partial<SessionMeta> = {}): SessionMeta => ({
  id, title: id, createdAt: 1, updatedAt: 1, cwd: 'C:/work/app', status: 'idle', harnessRef: {}, usage,
  config: { harness: 'claude', projectRoot: 'C:/work/app', permissionMode: 'ask' }, ...over
});
const bot = (over: Partial<Bot> = {}): Bot => ({
  id: 'dev', name: 'Desktop Dev', role: 'Looks after the app.', color: 'blue', harness: 'claude', projects: 'all', permissionMode: 'full-auto', merge: 'ask', proactivity: 'suggest',
  hours: { from: 8, to: 20 }, createdAt: 1, updatedAt: 1, chatSessionId: 's_chat', memory: [], ...over
});
const job = (over: Partial<BotJob> = {}): BotJob => ({
  id: 'job_aaaaaa', botId: 'dev', title: 'Stop the flicker', brief: 'x', projectRoot: 'C:/work/app', createdAt: Date.now() - 180_000, updatedAt: 1, sessionIds: ['s_job'], extras: [],
  autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {}, ...over
});
/** It ended with commits that were never merged, which nobody has to do anything about. */
const kept = (over: Partial<BotJob> = {}): BotJob => job({ ended: { outcome: 'finished', summary: 'x', at: 1 }, cleanup: { state: 'blocked', why: 'commits', calm: true, reason: 'Not merged: 11 commits are kept in its folder and branch.', at: 1 }, ...over });
const chat = session('s_chat', { title: 'Desktop Dev', cwd: 'C:/data/bots/dev', bot: { botId: 'dev', role: 'chat' } });
const work = session('s_job', { title: 'Stop the flicker', status: 'running', bot: { botId: 'dev', role: 'job', jobId: 'job_aaaaaa' } });
const settings = { folders: ['C:/work/app', 'C:/work/site'], recentProjects: [], folderStyles: {}, folderOrder: [], collapsedFolders: [], sidebarView: 'bots', defaultHarness: 'claude', defaultModelByHarness: {}, defaultPermissionMode: 'full-auto', providers: [] } as unknown as AppSettings;

function world(over: Partial<BotsSnapshot> = {}, sessions: SessionMeta[] = [chat, work, session('s_plain', { title: 'My own session' })]) {
  useStore.setState({ sessions, settings, activeId: null, view: 'chat', toasts: [], models: {}, modelCatalog: { claude: { models: [], loading: false }, pi: { models: [], loading: false } }, availability: {}, panelTab: 'changes', panelBottomOpened: [], layout: singlePaneLayout() } as never);
  useBots.setState({ bots: [bot()], jobs: [job()], suggestions: [], decisions: undefined, restore: [], recaps: [], reviews: undefined, problem: undefined, loaded: true, editor: null, leftovers: null, showEnded: [], ...over });
}
const calls = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel).map(([, request]) => request);
const layout = (name: string) => within(screen.getByRole('group', { name: 'Session list layout' })).getByRole('button', { name });
const confirm = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  invoke.mockClear();
  for (const key of Object.keys(answers)) delete answers[key];
  answers['bots:draftRules'] = () => [];
  answers['settings:update'] = (patch) => { useStore.setState({ settings: { ...useStore.getState().settings!, ...patch } }); };
  answers['bots:open'] = () => ({ sessionId: 's_chat' });
  answers['sessions:transcriptPage'] = () => ({ items: [], start: 0, total: 0, seq: 0 });
  answers['git:folderBranch'] = answers['git:summary'] = () => ({});
  world();
});
afterEach(async () => { await act(async () => { cleanup(); }); });

describe('job updates', () => {
  const url = 'https://github.com/a/b/pull/7';
  const rows = [
    { jobId: 'job_done', title: 'Cache the icons', text: 'Queued', state: 'queued' as const },
    { jobId: 'job_done', title: 'Cache the icons', text: 'Cleanup complete', state: 'done' as const, url },
    { jobId: 'job_aaaaaa', title: 'Stop the flicker', text: 'Started', state: 'working' as const },
    { jobId: 'job_aaaaaa', title: 'Stop the flicker', text: 'Needs your input: start', state: 'needs-you' as const },
    { jobId: 'job_old', title: 'From before', text: 'Started' }
  ];
  const shown = (testId: string, title: string) => screen.getAllByTestId(testId).map((row) => [row.querySelector(title)!.textContent, row.getAttribute('data-status'), row.querySelector('.bot-pill')?.textContent ?? null]);
  const listed = () => shown('ongoing-job', '.ongoing-desc');
  const happened = (over: Partial<JobRecap> = {}): JobRecap => ({ sessionId: 's_chat', rows, ...over });

  it('lists a job once, with what happened to it since you wrote: finished jobs and their PR stay, those that need you lead', () => {
    world({ recaps: [happened()] });
    render(<OngoingActivityStrip session={chat} />);
    expect(listed()).toEqual([['Stop the flicker', 'working', 'Working'], ['From before', null, null], ['Cache the icons', 'done', 'Done']]);
    const list = screen.getByTestId('ongoing-jobs');
    expect(list.textContent).toContain('Jobs35 updates since you wrote');
    expect(screen.getByRole('link', { name: 'View PR #7' }).getAttribute('href')).toBe(url);
    const [open, , done] = screen.getAllByTestId('ongoing-job');
    expect(open!.querySelector('.bot-job-latest')?.textContent).toBe('Needs your input: start');
    expect(open!.querySelector('ol'), 'the history is behind the row').toBeNull();
    fireEvent.click(within(open!).getByRole('button', { expanded: false }));
    expect([...open!.querySelectorAll('ol li')].map((line) => line.textContent)).toEqual(['Started', 'Needs your input: start']);
    expect(within(open!).getByRole('button', { name: 'Drop' })).toBeTruthy();
    // A job deleted since has no card left, only what was recorded.
    fireEvent.click(done!.querySelector('.bot-job-head')!);
    expect([...done!.querySelectorAll('ol li')].map((line) => line.textContent)).toEqual(['Queued', 'Cleanup complete']);
    expect(within(done!).queryByRole('button', { name: 'Drop' })).toBeNull();
    // The link goes where it says and does not toggle its row.
    fireEvent.click(screen.getByRole('link', { name: 'View PR #7' }));
    expect(done!.querySelector('ol')).not.toBeNull();
  });

  it('keeps open jobs listed with how they stand once you wrote and nothing happened since, and flags failed checks', () => {
    const pr = { url, number: 7, state: 'open', head: 'a', base: 'main', checks: 'failed', merge: 'blocked' } as const;
    world({ jobs: [job({ pr }), job({ id: 'job_b', title: 'Waits its turn', sessionIds: [] })], recaps: [happened({ before: 'u1' })] });
    render(<OngoingActivityStrip session={chat} />);
    expect(listed().map(([title]) => title)).toEqual(['Stop the flicker', 'Waits its turn']);
    const list = screen.getByTestId('ongoing-jobs');
    expect(list.textContent).toContain('Nothing new since you wrote');
    expect(screen.getAllByTestId('ongoing-job')[0]!.textContent).toMatch(/Working · PR 7.*Checks failed#7Working/);
  });

  it('records updates from before something you wrote, folded, as they stood then', () => {
    render(<JobRecapList rows={rows} />);
    const recap = screen.getByTestId('job-recap');
    expect(recap.querySelector(':scope > summary')!.textContent).toBe('Earlier job updates · 3 jobs');
    expect(recap.hasAttribute('open')).toBe(false);
    expect(shown('job-recap-row', '.job-recap-title')).toEqual([['Cache the icons', 'done', 'Done'], ['Stop the flicker', 'needs-you', 'Needs you'], ['From before', null, null]]);
    expect([...recap.querySelectorAll('ol li')].map((line) => line.textContent)).toEqual(['Queued', 'Cleanup complete', 'Started', 'Needs your input: start', 'Started']);
    expect(screen.getByRole('link', { name: 'View PR #7' }).getAttribute('href')).toBe(url);
  });
});

describe('the sidebar', () => {
  it('B-02: lists bots under their own tab and keeps their sessions out of the other two', async () => {
    const { container } = render(<Sidebar />);
    expect(screen.getByTestId('bot-row').textContent).toMatch(/Desktop Dev.*1 job working/);
    expect(container.querySelectorAll('[data-testid="session-row"]')).toHaveLength(0);
    for (const name of ['Recent', 'Projects']) {
      await act(async () => { fireEvent.click(layout(name)); });
      expect([...container.querySelectorAll('[data-testid="session-row"]')].map((row) => row.getAttribute('data-session-id'))).toEqual(['s_plain']);
      expect(screen.queryByTestId('bot-row')).toBeNull();
    }
  });

  it('says on every tab that a bot is waiting for you, and what for', async () => {
    const asked = job({ pr: { url: 'https://github.com/o/r/pull/1', number: 1, state: 'open', head: 'a', base: 'main', checks: 'passed', merge: 'ready' }, mergeRequest: { head: 'a', base: 'main', summary: 'x', at: 1, cardId: 'c' } });
    world({ jobs: [asked] }, [chat, { ...work, status: 'idle' }]);
    render(<Sidebar />);
    expect(screen.getByTestId('bot-row').textContent).toContain('Needs you: Stop the flicker');
    expect(screen.getByTestId('bot-row').getAttribute('data-status')).toBe('awaiting');
    await act(async () => { fireEvent.click(layout('Recent')); });
    expect(screen.getByTitle('1 waiting for you')).toBeTruthy();
  });

  it('opens a bot, keeps archived ones apart, and offers a first one when there are none', async () => {
    world({ bots: [bot(), bot({ id: 'old', name: 'Old one', archived: true, chatSessionId: null })] });
    const view = render(<Sidebar />);
    await act(async () => { fireEvent.click(screen.getByTestId('bot-row')); });
    expect(calls('bots:open')).toEqual([{ id: 'dev' }]);
    expect(useStore.getState().activeId).toBe('s_chat');
    fireEvent.click(screen.getByTestId('sidebar-archived'));
    expect(screen.getByTestId('bot-row').textContent).toContain('Old one');
    view.unmount();
    world({ bots: [], jobs: [] });
    render(<Sidebar />);
    fireEvent.click(screen.getAllByRole('button', { name: 'New bot' })[0]!);
    expect(useBots.getState().editor).toEqual({});
  });

  it('shows no bots where the host refuses them, such as a paired browser', () => {
    (window.harness as { can?: (channel: string) => boolean }).can = (channel) => !channel.startsWith('bots:');
    try {
      render(<Sidebar />);
      expect(screen.queryByRole('button', { name: /^Bots/ })).toBeNull();
      expect(screen.queryByTestId('bot-row')).toBeNull();
      expect(connectBots()).toBeTypeOf('function');
      expect(calls('bots:snapshot')).toEqual([]);
    } finally { delete (window.harness as { can?: unknown }).can; }
  });

  it('says so when a bot could not answer', () => {
    expect(summarize(bot(), [], [{ ...chat, status: 'error' }])).toMatchObject({ failed: true, line: expect.stringContaining('Couldn’t answer') });
  });
});

describe('a bot’s jobs in the sidebar', () => {
  const pr = { url: 'https://github.com/o/r/pull/7', number: 7, state: 'open' as const, head: 'a', base: 'main', checks: 'passed' as const, merge: 'ready' as const };
  const jobSession = (id: string, jobId: string, over: Partial<SessionMeta> = {}, botId = 'dev') => session(id, { bot: { botId, role: 'job', jobId }, ...over });
  const old = job({ id: 'job_old', title: 'Old but asks', createdAt: 100, sessionIds: ['s_old'] });
  const fresh = job({ id: 'job_new', title: 'Newest', createdAt: 300, sessionIds: ['s_new', 's_new2'] });
  const queued = job({ id: 'job_wait', title: 'Not started', createdAt: 200, sessionIds: [] });
  const site = job({ id: 'job_site', botId: 'web', title: 'Site work', createdAt: 400, sessionIds: ['s_site'], pr: { ...pr, checks: 'running' } });
  const ended = (n: number, over: Partial<BotJob> = {}) => job({ id: `job_end${n}`, title: `Ended ${n}`, createdAt: n, sessionIds: [`s_end${n}`], ended: { outcome: 'landed', summary: 'x', at: n }, cleanup: { state: 'done', at: n }, ...over });
  const crowd = (): SessionMeta[] => [
    { ...chat, lastUserMessageAt: 50 }, session('s_web', { title: 'Website', lastUserMessageAt: 20, bot: { botId: 'web', role: 'chat' } }), session('s_plain', { title: 'My own session' }),
    jobSession('s_old', 'job_old', { status: 'awaiting' }), jobSession('s_new', 'job_new', { status: 'running' }), jobSession('s_new2', 'job_new'), jobSession('s_site', 'job_site', {}, 'web'), jobSession('s_end1', 'job_end1', { archived: true })
  ];
  const crew = (over: Partial<BotsSnapshot> = {}, sessions = crowd()) => world({ bots: [bot(), bot({ id: 'web', name: 'Website', chatSessionId: 's_web' })], jobs: [old, queued, fresh, site], ...over }, sessions);
  /** Each row as `level:text`, in order. */
  const tree = () => screen.getAllByRole('treeitem').map((row) => `${row.getAttribute('aria-level')}:${row.querySelector('.session-label-name, .bot-job-title')?.textContent}${row.querySelector('.bot-job-state') ? ` | ${row.querySelector('.bot-job-state')!.textContent}` : ''}`);
  const row = (name: string) => screen.getAllByRole('treeitem').find((item) => item.getAttribute('aria-label')!.startsWith(name))!;
  const selected = () => screen.getAllByRole('treeitem').filter((item) => item.getAttribute('aria-selected') === 'true').map((item) => item.getAttribute('aria-label'));
  const press = async (key: string, over = {}) => { await act(async () => { fireEvent.keyDown(document.activeElement!, { key, ...over }); }); };

  it('puts each bot’s open jobs under it, those that need you first and then the newest, in the words of the cards', async () => {
    crew({ jobs: [old, queued, fresh, site, ended(1)] });
    render(<Sidebar />);
    expect(tree()).toEqual(['1:Desktop Dev', '2:Old but asks | Needs you', '2:Newest | Working', '2:Not started | Queued', '2:Ended | 1', '1:Website', '2:Site work | Checks running']);
    expect(row('Old but asks').title).toBe('Old but asks\nIt has a question. Open its session and answer it.');
    act(() => crew({ jobs: [{ ...fresh, sessionIds: ['s_new2'], pr, mergeRequest: { head: 'a', base: 'main', summary: 'x', at: 1, cardId: 'c' } }, { ...site, pr: { ...pr, checks: 'failed' } }] }));
    expect(tree()).toEqual(['1:Desktop Dev', '2:Newest | Ready to merge', '1:Website', '2:Site work | Checks failed']);
    expect(row('Newest').getAttribute('aria-label')).toBe('Newest, Ready to merge, Needs you');
    // Jobs stay out of the other lists, folded or not.
    for (const name of ['Recent', 'Projects']) {
      await act(async () => { fireEvent.click(layout(name)); });
      expect(screen.getAllByTestId('session-row').map((entry) => entry.getAttribute('data-session-id'))).toEqual(['s_plain']);
      expect(screen.queryByRole('tree')).toBeNull();
    }
  });

  it('says the same as the strip above the composer, for every job of the bot', () => {
    const review = { ...pr, checks: 'running' as const };
    const jobs = [
      old, queued, fresh,
      job({ id: 'job_ask', title: 'Asks to merge', createdAt: 80, sessionIds: ['s_new2'], pr, mergeRequest: { head: 'a', base: 'main', summary: 'x', at: 1, cardId: 'c' } }),
      job({ id: 'job_fail', title: 'Checks fail', createdAt: 70, sessionIds: ['s_new2'], pr: { ...pr, checks: 'failed' } }), job({ id: 'job_run2', title: 'Checks go', createdAt: 60, sessionIds: ['s_new2'], pr: review })
    ];
    crew({ jobs });
    render(<><Sidebar /><OngoingActivityStrip session={chat} /></>);
    const read = (rows: HTMLElement[], title: string, state: string) => Object.fromEntries(rows.map((entry) => [entry.querySelector(title)!.textContent, [entry.dataset.status, entry.querySelector(state)!.textContent]]));
    const strip = read(screen.getAllByTestId('ongoing-job'), '.ongoing-desc', '.bot-pill');
    expect(strip).toMatchObject({ 'Asks to merge': ['needs-you', 'Ready to merge'], 'Checks fail': ['review', 'Checks failed'], 'Checks go': ['review', 'Checks running'], 'Not started': ['queued', 'Queued'], Newest: ['working', 'Working'] });
    expect(read(screen.getAllByTestId('bot-job-row'), '.bot-job-title', '.bot-job-state')).toEqual(strip);
  });

  it('B-33: says on the card, above the composer and in the sidebar what runs on in the background, and keeps the time', () => {
    vi.useFakeTimers({ now: new Date(2026, 0, 5, 12, 0, 30) });
    try {
      const now = Date.now();
      const one = job({ live: { activeAt: now - 12 * 60_000 } });
      const quiet = { ...work, status: 'idle' as const, ongoing: [{ id: 't', kind: 'task' as const, label: 'Draw 80 picture sheets', detail: 'local_bash', startedAt: now - 25 * 60_000 }] };
      world({ jobs: [one] }, [chat, quiet]);
      const Card = () => <JobCard job={useBots((s) => s.jobs[0]!)} />;
      render(<><Sidebar /><OngoingActivityStrip session={chat} /><Card /></>);
      const read = () => [screen.getByTestId('bot-job'), screen.getByTestId('ongoing-job')].map((place) => [place.dataset.status, place.querySelector('.bot-pill')?.textContent, place.querySelector('.bot-card-detail')?.textContent])
        .concat([[screen.getByTestId('bot-job-row').dataset.status, screen.getByTestId('bot-job-row').querySelector('.bot-job-state')?.textContent, `app · ${screen.getByTestId('bot-job-row').title.split('\n')[1]}`]]);
      const says = (...what: string[]) => expect(read()).toEqual([what, what, what]);
      says('background', 'In background · 25m', 'app · Working in the background · 25m · Draw 80 picture sheets · last activity 12m ago');
      // Bit by bit, as it is drawn: the clock's own minute passes halfway.
      for (let n = 0; n < 6; n++) act(() => { vi.advanceTimersByTime(10_000); });
      says('background', 'In background · 26m', 'app · Working in the background · 26m · Draw 80 picture sheets · last activity 13m ago');
      act(() => { useBots.setState({ jobs: [{ ...one, live: { activeAt: now - 60 * 60_000, stuck: true } }] }); });
      says('background', 'May be stuck', 'app · Working in the background · 26m · Draw 80 picture sheets · last activity 1h 1m ago · may be stuck');
      act(() => { useBots.setState({ jobs: [{ ...one, live: { activeAt: now, next: 'you' } }] }); useStore.setState({ sessions: [chat, { ...work, status: 'idle' }] }); });
      says('idle', 'Waits for you', 'app · Nothing is running. Write to the bot to carry on. · last activity 1m ago');
      act(() => { useBots.setState({ jobs: [{ ...one, live: {} }] }); });
      says('deciding', 'With the bot', 'app · The bot decides what comes next');
    } finally { vi.useRealTimers(); }
  });

  it('B-64: says that the bot holds a job and why, below what goes on, and never counts it as waiting for the user', () => {
    const held = job({ id: 'job_held', title: 'Held', createdAt: 95, sessionIds: ['s_new2'], hold: { why: 'waits until the split has landed', at: 1 }, live: { next: 'bot' } });
    const free = job({ id: 'job_free', title: 'Free', createdAt: 60, sessionIds: ['s_new2'], live: { next: 'you' } });
    const recaps = [{ sessionId: 's_chat', rows: [{ jobId: 'job_held', title: 'Held', text: 'Put on hold', state: 'on-hold' as const }] }];
    crew({ jobs: [held, free], recaps });
    render(<><Sidebar /><OngoingActivityStrip session={chat} /><JobCard job={held} /></>);
    const rows = screen.getAllByTestId('ongoing-job');
    expect(rows.map((row) => [row.querySelector('.ongoing-desc')?.textContent, row.querySelector('.bot-pill')?.textContent])).toEqual([['Free', 'Waits for you'], ['Held', 'On hold']]);
    expect(rows[1]!.querySelector('.bot-job-latest')?.textContent).toBe('On hold by the bot: waits until the split has landed');
    expect(screen.getByTestId('ongoing-jobs').dataset.needs).toBeUndefined();
    expect(screen.getByTestId('bot-job').textContent).toContain('On hold by the bot: waits until the split has landed');
    expect(summarize(useBots.getState().bots[0]!, [held], useStore.getState().sessions).needs).toBe(0);
  });

  it('opens the session its card opens and selects that row, and the bot still opens its chat', async () => {
    crew();
    render(<Sidebar />);
    await act(async () => { fireEvent.click(row('Newest')); });
    expect(useStore.getState().activeId).toBe('s_new');
    expect(selected()).toEqual(['Newest, Working']);
    expect(row('Desktop Dev').className).toContain('holds-active');
    expect(row('Website').className).not.toContain('holds-active');
    // Another session of the same job is still that job.
    act(() => useStore.setState({ activeId: 's_new2' }));
    expect(selected()).toEqual(['Newest, Working']);
    await act(async () => { fireEvent.click(row('Desktop Dev')); });
    expect(useStore.getState().activeId).toBe('s_chat');
    expect(selected()).toEqual([row('Desktop Dev').getAttribute('aria-label')]);
  });

  it('shows a job without a session as waiting, and leads to its bot instead of failing', async () => {
    crew();
    render(<Sidebar />);
    expect(row('Not started').title).toContain('No session to open. Opens Desktop Dev instead.');
    await act(async () => { fireEvent.click(row('Not started')); });
    expect(useStore.getState()).toMatchObject({ activeId: 's_chat', toasts: [] });
  });

  it('remembers what you fold, and a folded bot still says that you are needed and holds the selection', async () => {
    crew();
    const view = render(<Sidebar />);
    await act(async () => { fireEvent.click(within(row('Desktop Dev')).getByTestId('bot-fold')); });
    expect(calls('settings:update')).toEqual([{ expandedBots: { dev: false } }]);
    expect(calls('bots:open')).toEqual([]);
    view.unmount();
    render(<Sidebar />);
    expect(tree()).toEqual(['1:Desktop Dev', '1:Website', '2:Site work | Checks running']);
    expect(row('Desktop Dev').getAttribute('aria-expanded')).toBe('false');
    expect(within(row('Desktop Dev')).getByTitle('1 waiting for you').textContent).toBe('1');
    act(() => useStore.setState({ activeId: 's_new' }));
    expect(selected()).toEqual([row('Desktop Dev').getAttribute('aria-label')]);
  });

  it('keeps both when two bots are folded faster than the first is saved', async () => {
    crew();
    answers['settings:update'] = () => new Promise(() => undefined);
    render(<Sidebar />);
    for (const name of ['Desktop Dev', 'Website']) await act(async () => { fireEvent.click(within(row(name)).getByTestId('bot-fold')); });
    expect(calls('settings:update').at(-1)).toEqual({ expandedBots: { dev: false, web: false } });
    expect(tree()).toEqual(['1:Desktop Dev', '1:Website']);
  });

  it('keeps ended jobs behind one closed row, the last 20 of them, and opens their archived session', async () => {
    crew({ jobs: [fresh, ended(1), ...Array.from({ length: 21 }, (_, n) => ended(n + 2, { sessionIds: [] }))] });
    const view = render(<Sidebar />);
    expect(tree()).toEqual(['1:Desktop Dev', '2:Newest | Working', '2:Ended | 20', '1:Website']);
    expect(row('Website').hasAttribute('aria-expanded'), 'no arrow without jobs').toBe(false);
    expect(within(row('Website')).queryByTestId('bot-fold')).toBeNull();
    view.unmount();
    // With nothing open the bot starts folded.
    crew({ jobs: [ended(1), ended(2, { ended: { outcome: 'dropped', summary: 'x', at: 2 }, sessionIds: [] })] });
    render(<Sidebar />);
    expect(tree()).toEqual(['1:Desktop Dev', '1:Website']);
    await act(async () => { fireEvent.click(screen.getByTestId('bot-fold')); });
    fireEvent.click(screen.getByTestId('bot-ended'));
    expect(tree()).toEqual(['1:Desktop Dev', '2:Ended | 2', '3:Ended 2 | Dropped', '3:Ended 1 | Done', '1:Website']);
    await act(async () => { fireEvent.click(row('Ended 1')); });
    expect(useStore.getState().activeId).toBe('s_end1');
    expect(selected()).toEqual(['Ended 1, Done']);
  });

  it('works from the keyboard as one tree with one tab stop', async () => {
    crew({ jobs: [old, fresh, site, ended(1)] });
    render(<Sidebar />);
    const stops = () => screen.getAllByRole('treeitem').filter((item) => item.tabIndex === 0).map((item) => item.getAttribute('aria-label')!.split(',')[0]);
    const at = () => document.activeElement?.getAttribute('aria-label')?.split(',')[0];
    expect(stops()).toEqual(['Desktop Dev']);
    act(() => row('Desktop Dev').focus());
    await press('ArrowDown');
    await press('ArrowDown');
    expect([at(), stops()]).toEqual(['Newest', ['Newest']]);
    await press('Enter');
    expect(useStore.getState().activeId).toBe('s_new');
    await press('ArrowDown');
    await press('ArrowRight');
    await press('ArrowRight');
    expect(at()).toBe('Ended 1');
    await press('ArrowLeft');
    await press('ArrowLeft');
    expect([at(), tree().length]).toEqual(['Ended jobs', 6]);
    await press('ArrowLeft');
    await press('ArrowLeft');
    expect([at(), row('Desktop Dev').getAttribute('aria-expanded')]).toEqual(['Desktop Dev', 'false']);
    await press('ArrowRight');
    await press('End');
    expect(at()).toBe('Site work');
    await press('Home');
    expect(at()).toBe('Desktop Dev');
    await press('ArrowDown', { ctrlKey: true });
    expect(at(), 'Ctrl+Arrow belongs to the window').toBe('Desktop Dev');
  });

  it('B-47: a row carries its session when dragged and says what the other pane shows, and stays the same tree item', async () => {
    crew({ jobs: [old, queued, fresh, ended(1)] });
    useStore.setState({ activeId: 's_new', layout: { orientation: 'horizontal', panes: [{ id: 'p1', sessionId: 's_new' }, { id: 'p2', sessionId: 's_web' }], activePaneId: 'p1', sizes: [0.5, 0.5] } });
    useBots.setState({ showEnded: ['dev'] });
    render(<Sidebar />);
    const drags = () => Object.fromEntries(screen.getAllByRole('treeitem').map((item) => [item.getAttribute('aria-label')!.split(',')[0], item.draggable]));
    expect(drags()).toEqual({ 'Desktop Dev': true, 'Old but asks': true, Newest: true, 'Not started': false, 'Ended jobs': false, 'Ended 1': true, Website: true });
    expect([row('Website').className.includes('in-pane'), row('Newest').className.includes('in-pane'), selected()]).toEqual([true, false, ['Newest, Working']]);
    const carried: Record<string, string> = {};
    const dataTransfer = { effectAllowed: '', setData: (type: string, value: string) => { carried[type] = value; } };
    fireEvent.dragStart(row('Newest'), { dataTransfer });
    expect(carried).toEqual({ 'text/plain': 's_new', 'application/x-vocs-session': 's_new' });
    expect(row('Newest').className).toContain('dragging');
    fireEvent.dragEnd(row('Newest'));
    expect(row('Newest').className).not.toContain('dragging');
    // The arrow folds with the key held as without it, and opens nothing.
    await act(async () => { fireEvent.click(within(row('Desktop Dev')).getByTestId('bot-fold'), { ctrlKey: true }); });
    expect([row('Desktop Dev').getAttribute('aria-expanded'), calls('bots:open')]).toEqual(['false', []]);
  });

  it('keeps up as jobs change, without moving rows under the pointer or losing the keyboard', async () => {
    crew({ jobs: [old, fresh] }, crowd().map((entry) => (entry.id === 's_old' ? { ...entry, status: 'idle' as const } : entry)));
    render(<Sidebar />);
    expect(tree().slice(0, 3)).toEqual(['1:Desktop Dev', '2:Newest | Working', '2:Old but asks | With the bot']);
    fireEvent.pointerMove(screen.getByRole('tree'));
    const added = job({ id: 'job_add', title: 'Just started', createdAt: 900, sessionIds: [] });
    act(() => crew({ jobs: [old, fresh, added] }));
    expect(tree().slice(0, 4)).toEqual(['1:Desktop Dev', '2:Newest | Working', '2:Old but asks | Needs you', '2:Just started | Queued']);
    // Another one that comes, or turns to you, goes last as well.
    const later = job({ id: 'job_later', title: 'Even later', createdAt: 950, sessionIds: [], attention: { kind: 'start', text: 'x', at: 1 } });
    act(() => crew({ jobs: [old, fresh, added, later] }));
    expect(tree()[4]).toBe('2:Even later | Needs you');
    act(() => crew({ jobs: [old, fresh, added] }));
    fireEvent.pointerLeave(screen.getByRole('tree'));
    expect(tree().slice(0, 4)).toEqual(['1:Desktop Dev', '2:Old but asks | Needs you', '2:Just started | Queued', '2:Newest | Working']);
    // A pointer left lying there does not keep what needs you from coming first.
    vi.useFakeTimers();
    try {
      fireEvent.pointerMove(screen.getByRole('tree'));
      act(() => crew({ jobs: [old, { ...fresh, attention: { kind: 'limit', text: 'x', at: 1 } }, added] }));
      expect(tree()[1]).toBe('2:Old but asks | Needs you');
      act(() => { vi.advanceTimersByTime(3000); });
      expect(tree().slice(1, 3)).toEqual(['2:Newest | Needs you', '2:Old but asks | Needs you']);
    } finally { vi.useRealTimers(); }
    act(() => crew({ jobs: [old, fresh, added] }));
    act(() => row('Newest').focus());
    // The window goes to the background, which blurs the row but leaves it the focused one.
    fireEvent.blur(row('Newest'));
    act(() => crew({ jobs: [old, added, { ...fresh, ended: { outcome: 'landed', summary: 'x', at: 1 }, cleanup: { state: 'done', at: 1 } }] }));
    expect(document.activeElement).toBe(row('Desktop Dev'));
  });

  it('Ctrl+Arrow walks the rows on screen, and starts from the job or bot an unlisted session belongs to', () => {
    crew({ jobs: [old, queued, fresh, site, ended(1)] });
    const model = (expandedBots = {}) => sidebarNavModel(crowd(), { ...settings, expandedBots }, useBots.getState());
    const from = (id: string, expandedBots = {}) => sidebarNavStart(model(expandedBots), crowd(), useBots.getState().jobs, id);
    expect(model()).toEqual([{ root: 'dev', sessionIds: ['s_chat', 's_old', 's_new'] }, { root: 'web', sessionIds: ['s_web', 's_site'] }]);
    expect(model({ dev: false })[0]).toEqual({ root: 'dev', sessionIds: ['s_chat'] });
    expect([from('s_new'), from('s_new2'), from('s_new', { dev: false }), from('s_plain')]).toEqual(['s_new', 's_new', 's_chat', 's_plain']);
    expect(from('s_end1'), 'hidden among the ended ones').toBe('s_chat');
    useBots.setState({ showEnded: ['dev'] });
    expect([model()[0]!.sessionIds, model({ dev: false })[0]!.sessionIds, from('s_end1')]).toEqual([['s_chat', 's_old', 's_new', 's_end1'], ['s_chat'], 's_end1']);
  });
});

it('keeps up with the host, and a slow first answer never undoes a newer push', async () => {
  useBots.setState({ loaded: false, bots: [] });
  let answer: (value: unknown) => void = () => undefined;
  answers['bots:snapshot'] = () => new Promise((resolve) => { answer = resolve; });
  const off = connectBots();
  act(() => pushes.get('push:botsChanged')!({ bots: [bot({ name: 'Pushed' })], jobs: [], suggestions: [], restore: [] }));
  await act(async () => { answer({ bots: [], jobs: [], suggestions: [], restore: [] }); });
  expect(useBots.getState()).toMatchObject({ loaded: true, bots: [{ name: 'Pushed' }] });
  // A review that is gone leaves with the next push, which doesn't name it.
  const empty = { bots: [], jobs: [], suggestions: [], restore: [] };
  act(() => pushes.get('push:botsChanged')!({ ...empty, reviews: [{ jobId: 'x' }] }));
  act(() => pushes.get('push:botsChanged')!(empty));
  expect(useBots.getState().reviews).toBeUndefined();
  off();
});

it('says once that the bots came from an older copy, until that is clicked away', async () => {
  useStore.setState({ toasts: [] });
  answers['bots:snapshot'] = () => ({ bots: [bot()], jobs: [], suggestions: [], restore: [], notice: 'Your saved bots were damaged.' });
  const off = connectBots();
  await act(async () => undefined);
  expect(useStore.getState().toasts).toEqual([{ id: 'bots-notice', kind: 'error', text: 'Your saved bots were damaged.' }]);
  expect(useBots.getState()).not.toHaveProperty('notice');
  useStore.getState().dismissToast('bots-notice');
  off();
});

describe('cards', () => {
  const buttons = () => within(screen.getByRole('article')).getAllByRole('button').map((button) => button.textContent);

  it('B-05: a working job says since when, opens its session, and can be stopped', async () => {
    render(<JobCard job={job()} />);
    expect(screen.getByRole('article').textContent).toMatch(/Working.*app · Started 3m ago/);
    expect(buttons()).toEqual(['Open session', 'Stop', 'Review automatically', 'Merge when ready', 'Drop']);
    answers['bots:job'] = () => ({ message: 'Stopped' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Stop' })); });
    expect(calls('bots:job')).toEqual([{ id: 'job_aaaaaa', action: 'stop' }]);
  });

  it('B-52: offers Stop while something it started still runs, and not once nothing does', () => {
    const idle = { ...work, status: 'idle' as const };
    const shown = (over: Partial<BotJob>, meta: Partial<SessionMeta> = {}) => {
      world({ bots: [bot()], jobs: [job(over)] }, [chat, { ...idle, ...meta }]);
      const { unmount } = render(<JobCard job={job(over)} />);
      const stop = buttons().includes('Stop');
      unmount();
      return stop;
    };
    expect(shown({ live: { next: 'you', left: ['server.js'] } })).toBe(true);
    expect(shown({ live: { next: 'you' } })).toBe(false);
    world({ bots: [bot()], jobs: [] }, [chat, { ...work, status: 'running' }]);
    const { unmount } = render(<JobCard job={job({ live: { left: ['server.js'] } })} />);
    expect(screen.getByRole('article').textContent, 'also while it works').toContain('Still running: server.js');
    unmount();
    expect(shown({}, { status: 'awaiting', ongoing: [{ id: 't', kind: 'task', label: 'npm run dev', startedAt: 1 }] }), 'also while it asks you something').toBe(true);
    expect(shown({ live: { left: ['server.js'] }, ended: { outcome: 'finished', summary: '', at: 1 }, cleanup: { state: 'done', at: 1 } })).toBe(false);
  });

  it('B-46: names the effort of a job, and the bot’s own beside it where the two differ', () => {
    const shown = (jobOver: Partial<BotJob>, over: Partial<SessionMeta> = {}, botOver: Partial<Bot> = { effort: 'medium' }) => {
      world({ bots: [bot(botOver)], jobs: [job(jobOver)] }, [chat, { ...work, ...over }, session('s_two', { config: { ...work.config, effort: 'high' } })]);
      const { unmount } = render(<><JobCard job={job(jobOver)} /><OngoingActivityStrip session={chat} /></>);
      expect(screen.getByTestId('ongoing-job').textContent, 'the strip has no room for it').not.toContain('medium');
      const text = screen.queryByTestId('bot-effort')?.textContent;
      unmount();
      return text;
    };
    const at = (effort: 'medium' | 'high' | null) => ({ config: { ...work.config, effort } });
    expect(shown({}, at('medium'))).toBe('medium');
    expect(shown({}, at('high'))).toBe('high (bot: medium)');
    expect(shown({ effort: 'high' }, { ...at('high'), activeEffort: 'medium' }), 'what it runs at now, not what it began with').toBe('medium');
    expect(shown({ sessionIds: ['s_job', 's_two'] }, at('medium'))).toBe('medium, high (bot: medium)');
    expect(shown({ sessionIds: [] })).toBe('medium');
    expect(shown({ sessionIds: [], effort: 'high' })).toBe('high (bot: medium)');
    expect(shown({}, at('high'), {})).toBe('high (bot: default)');
    expect(shown({}, {}, {}), 'the harness decides').toBeUndefined();
    expect(shown({ sessionIds: ['s_gone'] }), 'nobody can tell any more').toBeUndefined();
  });

  // As Claude's catalog says it, and as Pi's does.
  it.each([{ supportedEfforts: [] }, { supportsReasoning: false }])('B-46: names no effort where the model takes none: %o', (takes) => {
    const model = { provider: 'anthropic', model: 'claude-haiku' };
    world({ bots: [bot({ effort: 'medium', model })] });
    useStore.setState({ modelCatalog: { claude: { models: [{ provider: 'anthropic', id: 'claude-haiku', displayName: 'Haiku', ...takes }], loading: false } } } as never);
    render(<JobCard job={job({ sessionIds: [] })} />);
    expect(screen.queryByTestId('bot-effort')).toBeNull();
  });

  it('B-12: says whether a job merges by itself or asks you, and switches between the two', async () => {
    const pr = { url: 'https://github.com/o/r/pull/12', number: 12, state: 'open' as const, head: 'a', base: 'main', checks: 'running' as const, merge: 'ready' as const };
    const mergeRequest = { head: 'a', base: 'main', summary: 'x', at: 1 };
    const text = () => screen.getByTestId('bot-job').textContent;
    const quiet = [chat, { ...work, status: 'idle' as const }];
    world({}, quiet);
    answers['bots:job'] = ({ action }) => ({ message: action });
    const { rerender } = render(<JobCard job={job({ pr })} />);
    expect(text()).toContain('PR 12 · checks running');
    expect(text()).not.toContain('merges');
    await act(async () => confirm('Merge when ready'));
    rerender(<JobCard job={job({ pr, mayMerge: true })} />);
    expect(text()).toContain('PR 12 · checks running · merges when ready');
    rerender(<JobCard job={job({ pr, mergeRequest, mayMerge: true })} />);
    expect(text()).toContain('PR 12 · merges when its checks pass');
    await act(async () => confirm('Ask me first'));
    expect(calls('bots:job')).toEqual([{ id: 'job_aaaaaa', action: 'merge' }, { id: 'job_aaaaaa', action: 'ask' }]);
    rerender(<JobCard job={job({ pr, mergeRequest })} />);
    expect(text()).toContain('PR 12 · asks you when its checks pass');
    // Once it asks you, its card has the answer.
    rerender(<JobCard job={job({ pr: { ...pr, checks: 'passed' }, mergeRequest: { ...mergeRequest, cardId: 'merge_1' } })} />);
    expect(buttons()).toEqual(['Open session', 'PR 12', 'Review', 'Review automatically', 'Drop']);

    // A bot that merges by itself, unless this job was told to ask. A plain folder has nothing to merge.
    act(() => world({ bots: [bot({ merge: 'auto' })] }, quiet));
    rerender(<JobCard job={job({ pr })} />);
    expect(buttons()).toContain('Ask me first');
    rerender(<JobCard job={job({ pr, mayMerge: false })} />);
    expect(buttons()).toContain('Merge when ready');
    rerender(<JobCard job={job({ plain: true })} />);
    expect(buttons()).toEqual(['Open session', 'Drop']);
    expect(text()).not.toContain('merges');
  });

  it('B-15 and B-16: shows why nothing was removed, drops only after asking, and restores what was dropped', async () => {
    const left = job({ ended: { outcome: 'landed', summary: 'x', at: 1 }, cleanup: { state: 'blocked', why: 'files', reason: '2 files were never committed: a, b. Choose whether to keep or remove them.', at: 1 } });
    world({}, [{ ...work, status: 'idle' }]);
    const forgot = render(<JobCard job={left} />);
    expect(screen.getByRole('article').textContent).toContain('2 files were never committed: a, b.');
    expect(buttons()).toEqual(['Open session', 'Keep work', 'Remove work']);
    answers['bots:job'] = () => ({ message: 'Done.' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Keep work' })); });
    expect(calls('bots:job')).toEqual([{ id: 'job_aaaaaa', action: 'keep' }]);
    forgot.unmount();
    invoke.mockClear();
    const view = render(<><JobCard job={job()} /><ConfirmHost /></>);
    fireEvent.click(screen.getByRole('button', { name: 'Drop' }));
    expect(calls('bots:job')).toEqual([]);
    answers['bots:job'] = () => ({ message: 'Dropped and cleaned up.' });
    await act(async () => { confirm('Drop job'); });
    expect(calls('bots:job')).toEqual([{ id: 'job_aaaaaa', action: 'drop' }]);
    view.unmount();

    useBots.setState({ restore: [{ id: 'restore_1', jobId: 'job_aaaaaa', root: 'C:/work/app', ref: 'refs/x', sha: 'a', branch: 'vocscode/x', uncommitted: false, label: 'x', at: 1, expiresAt: Date.now() + 1e9 }] });
    // Nothing to bring back while it is still being taken down.
    const early = render(<JobCard job={job({ ended: { outcome: 'dropped', summary: 'x', at: 1 }, cleanup: { state: 'pending', at: 1 } })} />);
    expect(buttons()).toEqual(['Open session']);
    early.unmount();
    render(<JobCard job={job({ ended: { outcome: 'dropped', summary: 'x', at: 1 }, cleanup: { state: 'done', at: 1 } })} />);
    answers['bots:restore'] = () => ({ branch: 'vocscode/x' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Restore branch' })); });
    expect(useStore.getState().toasts.at(-1)?.text).toBe('Back as vocscode/x');
    const [first] = useBots.getState().restore;
    act(() => useBots.setState({ restore: [first!, { ...first!, id: 'restore_2', branch: 'second-try' }, { ...first!, id: 'restore_3', jobId: 'job_other0' }, { ...first!, id: 'restore_4', branch: 'on-main-already', landed: true }] }));
    expect(within(screen.getByRole('article')).getAllByRole('button').map((button) => button.textContent), 'each branch it had, and only its own').toEqual(['Open session', 'Restore vocscode/x', 'Restore second-try']);
  });

  it('says what dropping really does in a plain folder', async () => {
    render(<><JobCard job={job({ plain: true })} /><ConfirmHost /></>);
    fireEvent.click(screen.getByRole('button', { name: 'Drop' }));
    expect(await screen.findByText(/already changed in the folder stays as it is/)).toBeTruthy();
    expect(screen.queryByText(/restore point/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  });

  it('B-55: says how the local branch fared after a merge, with a button only when it could not be updated', async () => {
    const ended = { ended: { outcome: 'landed' as const, summary: 'x', at: 1 }, cleanup: { state: 'done' as const, at: 1 } };
    const names = () => screen.getAllByRole('button').map((button) => button.textContent);
    const { rerender } = render(<JobCard job={job({ ...ended, sync: { branch: 'develop', state: 'done' } })} />);
    expect(screen.getByTestId('bot-sync').textContent).toBe('Merged. Your local develop is up to date.');
    expect(names()).not.toContain('Update now');
    rerender(<JobCard job={job({ ...ended, sync: { branch: 'develop', state: 'held' } })} />);
    expect(screen.getByTestId('bot-sync').textContent).toContain('when you close Vocs Code');
    expect(names()).not.toContain('Update now');
    rerender(<JobCard job={job({ ...ended, sync: { branch: 'develop', state: 'failed', reason: 'you have changes in src/x.ts' } })} />);
    expect(screen.getByTestId('bot-sync').textContent).toBe('Merged. Your local develop was not updated: you have changes in src/x.ts.');
    expect(screen.getByRole('article').getAttribute('data-status'), 'it asks for nothing').toBe('done');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Update now' })); });
    expect(calls('bots:job')).toEqual([{ id: 'job_aaaaaa', action: 'sync' }]);
    rerender(<JobCard job={job(ended)} />);
    expect(screen.queryByTestId('bot-sync')).toBeNull();
  });

  it('B-21: a suggestion takes one of three answers, then shows which', async () => {
    const open = { id: 'sug_1', botId: 'dev', projectRoot: 'C:/work/app', title: 'Tidy tests', reason: 'They are slow.', brief: 'x', state: 'open' as const, at: 1 };
    useBots.setState({ suggestions: [open] });
    render(<SuggestionCard id="sug_1" text="Suggested: Tidy tests" />);
    expect(buttons()).toEqual(['Start', 'Not now', 'Don’t suggest this']);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Don’t suggest this' })); });
    expect(calls('bots:suggestion')).toEqual([{ id: 'sug_1', answer: 'never' }]);
    act(() => useBots.setState({ suggestions: [{ ...open, state: 'never' }] }));
    expect(screen.getByRole('article').textContent).toContain('Won’t be suggested again');
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('opens a pull request in the session of its job, from a job card, a merge card and a link', async () => {
    const pr = { url: 'https://github.com/o/r/pull/7', number: 7, state: 'open' as const, head: 'a'.repeat(40), base: 'main', checks: 'passed' as const, merge: 'ready' as const };
    world({ jobs: [job({ pr })] });
    answers['git:mergePreview'] = () => ({ head: pr.head, base: 'main', branch: 'x', drafts: { SQUASH: { title: 'T', body: '' } } });
    answers['git:pullRequest'] = () => ({ error: 'offline' });
    const request = { sessionId: 's_chat', source: 'tool' as const, url: pr.url, head: pr.head, base: 'main', summary: 'x', reason: 'y' };
    render(<><JobCard job={job({ pr })} /><MergeRequestCard sessionId="s_chat" itemId="i" request={request} /></>);
    for (const name of ['PR 7', 'Review PR']) {
      useStore.setState({ activeId: 's_chat', gitPullRequestPreview: null });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
      expect(useStore.getState(), name).toMatchObject({ activeId: 's_job', panelTab: 'branches', gitPullRequestPreview: { sessionId: 's_job', url: pr.url } });
    }
    expect(await openJobPullRequest('https://github.com/o/r/pull/8'), 'not one of its jobs').toBe(false);
  });

  it('draws a card where the conversation names it, and keeps the words once the job is gone', () => {
    const { rerender } = render(<JobCardById id="job_aaaaaa" text="Job: Stop the flicker" />);
    expect(screen.getByTestId('bot-job')).toBeTruthy();
    rerender(<JobCardById id="job_gone00" text="Job: Something old" />);
    expect(screen.queryByTestId('bot-job')).toBeNull();
    expect(screen.getByText('Job: Something old')).toBeTruthy();
  });
});

it('folds what the app told a bot into one line, and marks what a bot told its job', () => {
  const said = (over: object): TranscriptItem => ({ id: 'u1', kind: 'user', ts: 1, text: 'Updates from Vocs Code. Long text.', ...over } as TranscriptItem);
  const { rerender } = render(<Item item={said({ bot: { name: 'Desktop Dev', kind: 'update', title: 'Stop the flicker' } })} sessionId="s_chat" canEdit showThinking onImageExpand={() => undefined} />);
  expect(screen.getByTestId('bot-update').querySelector('summary')!.textContent).toContain('Update · Stop the flicker');
  expect((screen.getByTestId('bot-update') as HTMLDetailsElement).open).toBe(false);
  rerender(<Item item={said({ text: 'Fix it.', bot: { name: 'Desktop Dev', kind: 'brief' } })} sessionId="s_job" canEdit showThinking onImageExpand={() => undefined} />);
  expect(screen.getByText('From Desktop Dev')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Edit and rerun message' })).toBeNull();
});

describe('a review on a job’s card', () => {
  const free = { ...work, status: 'idle' as const };
  const quote = { jobId: 'job_aaaaaa', head: 'a'.repeat(40), target: 'main', harness: 'claude', model: { provider: 'anthropic', model: 'claude-opus-5-6' }, effort: 'high', sendsTo: 'Anthropic', agreement: 'b'.repeat(64), round: 1, used: 0, sessions: { planned: 5, most: 9 }, standards: true, criteria: [] as string[], repairable: true };
  const round = { id: 'rev_1', axis: 'standards' as const, round: 1, why: 'first' as const, status: 'changes' as const, head: 'a'.repeat(40), target: { name: 'main', sha: 'b' }, independence: 'same' as const,
    settings: { harness: 'claude' as const, asked: {}, source: { harness: 'bot' as const, model: 'bot' as const, effort: 'bot' as const }, reported: { model: 'claude-opus-5-6' } },
    findings: [{ id: 'f', ref: 'F1', classification: 'defect' as const, impact: 'Wrong sums', location: 'a.ts:1', expected: '3', observed: '-1', path: ['add'], actionable: true }] };
  const NONE = { axis: 'spec' as const, why: 'No criteria were given to check it against.' };
  const only = [{ axis: 'standards' as const, id: 'rev_1' }, NONE];
  const show = () => render(<><JobCard job={job()} /><ConfirmHost /></>);

  it('says what it costs before anything starts, and repairs only when ticked', async () => {
    world({}, [chat, free]);
    answers['bots:reviewQuote'] = () => quote;
    answers['bots:review'] = () => ({ message: 'Review started' });
    show();
    const open = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review' })); }); };
    await open();
    expect(screen.getByTestId('review-costs').textContent).toMatch(/aaaaaaaa.*1 extra session now: Standards.*At most 5 sessions are planned.*9 is the limit\. 0 used.*anthropic\/claude-opus-5-6, high effort.*go to Anthropic/);
    await act(async () => { confirm('Cancel'); });
    expect(calls('bots:review')).toEqual([]);
    await open();
    await act(async () => { confirm('Start review'); });
    expect(calls('bots:review')).toEqual([{ id: 'job_aaaaaa', action: 'start', head: quote.head, agreement: quote.agreement, repair: false, criteria: [] }]);
    await open();
    fireEvent.click(screen.getByRole('checkbox'));
    await act(async () => { confirm('Start review'); });
    expect(calls('bots:review').at(-1)).toMatchObject({ repair: true });
  });

  it('N06: says on which tip a review was made and that it still counts, and why a reviewer would look again', async () => {
    const base = 'Reviewed on main bbbbbbbb. Still valid on cccccccc: no shared files.';
    world({ reviews: [{ jobId: 'job_aaaaaa', repair: false, used: 1, most: 9, rounds: [{ ...round, status: 'passed', findings: [] }], axes: [{ axis: 'standards', id: 'rev_1', base }, NONE] }] }, [chat, free]);
    answers['bots:reviewQuote'] = () => ({ ...quote, again: ['Standards has only seen the earlier commit dddddddd.'] });
    show();
    expect(screen.getByTestId('review-base').textContent).toBe(base);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review' })); });
    expect(screen.getByTestId('review-again').textContent).toContain('only seen the earlier commit');
    await act(async () => { confirm('Cancel'); });
    expect(calls('bots:review')).toEqual([]);
  });

  it('N16: shows why a job can’t be reviewed, and starts nothing', async () => {
    world({}, [chat, free]);
    answers['bots:reviewQuote'] = () => ({ ...quote, held: 'Waiting for a supported review session. Not reviewed.' });
    show();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review' })); });
    expect(screen.getByTestId('review-held').textContent).toContain('Not reviewed.');
    expect(calls('bots:review')).toEqual([]);
  });

  it('offers none while the job works, in a plain folder or once it ended', () => {
    for (const [over, session] of [[{}, work], [{ plain: true }, free], [{ ended: { outcome: 'finished', summary: 'x', at: 1 }, cleanup: { state: 'done', at: 1 } }, free]] as const) {
      world({ jobs: [job(over as Partial<BotJob>)] }, [chat, session]);
      render(<JobCard job={job(over as Partial<BotJob>)} />);
      expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
      cleanup();
    }
  });

  it('shows the result, the real model, its family and what the pull request still lacks', async () => {
    world({ reviews: [{ jobId: 'job_aaaaaa', repair: false, used: 1, most: 9, axes: only, rounds: [round] }] }, [chat, free]);
    show();
    const text = screen.getByTestId('review-panel').textContent;
    for (const part of ['Review: Changes needed', '1 of 5 sessions', 'Spec: Not reviewed', 'No criteria were given', 'Fresh session · Same model family · Read-only', 'claude-opus-5-6', 'Wrong sums', 'A clean review of the latest commit', 'An open pull request', 'Your merge decision']) expect(text).toContain(part);
    answers['bots:review'] = () => ({ message: 'ok' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send findings to the builder' })); });
    expect(calls('bots:review')).toEqual([{ id: 'job_aaaaaa', action: 'repair' }]);
  });

  it('says beside a confirmed finding whose run that was, and only there', () => {
    const [finding] = round.findings;
    const shown = (state: 'confirmed' | 'unseen') => {
      world({ reviews: [{ jobId: 'job_aaaaaa', repair: true, used: 1, most: 9, axes: only, rounds: [{ ...round, findings: [{ ...finding!, proof: { state, detail: 'It failed as described.' } }] }] }] }, [chat, free]);
      show();
      const text = screen.getByTestId('review-finding').textContent;
      cleanup();
      return text;
    };
    expect(shown('confirmed')).toContain('Seen in the builder’s session, not run by the app.');
    expect(shown('unseen')).not.toContain('Seen in the builder’s session');
  });

  it('names a newer commit, and offers only to stop while it runs', () => {
    world({ reviews: [{ jobId: 'job_aaaaaa', repair: false, used: 1, most: 9, axes: only, rounds: [round], outdated: true }] }, [chat, free]);
    show();
    expect(screen.getByTestId('review-panel').textContent).toContain('This result is about an older one.');
    expect(screen.queryByRole('button', { name: 'Send findings to the builder' })).toBeNull();
    cleanup();
    world({ reviews: [{ jobId: 'job_aaaaaa', repair: false, used: 1, most: 9, axes: only, rounds: [{ ...round, status: 'running', findings: [] }] }] }, [chat, free]);
    show();
    expect(screen.getByRole('button', { name: 'Stop review' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Review' })).toBeNull();
  });

  it('N12, E04: takes the criteria, says how many sessions they make, and asks before it goes past the limit', async () => {
    world({}, [chat, free]);
    answers['bots:reviewQuote'] = () => ({ ...quote, used: 8, sessions: { planned: 0, most: 1 }, criteria: ['Adds'], suggested: true });
    answers['bots:review'] = () => ({ message: 'Review started' });
    show();
    const open = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Review' })); }); };
    await open();
    const field = screen.getByLabelText<HTMLTextAreaElement>(/Your criteria/);
    expect(field.value).toBe('Adds');
    expect(screen.getByTestId('review-costs').textContent).toMatch(/2 extra sessions now: Standards.*then Spec.*Neither sees what the other found/);
    expect(screen.getByTestId('review-over').textContent).toContain('allows 1 more');
    fireEvent.change(field, { target: { value: '' } });
    expect(screen.queryByTestId('review-over')).toBeNull();
    fireEvent.change(field, { target: { value: '- Adds\n2. Is called sum\n' } });
    await act(async () => { confirm('Start review'); });
    expect(calls('bots:review').at(-1)).toMatchObject({ criteria: ['Adds', 'Is called sum'], more: true });
    // The same commit again, with nothing left to check until the criteria change.
    answers['bots:reviewQuote'] = () => ({ ...quote, held: 'This commit has been reviewed already.', revisable: true, standards: false, criteria: ['Adds'], judged: ['Adds'] });
    await open();
    expect(screen.getByTestId('review-costs').textContent).toContain('Nothing is left to check');
    const before = calls('bots:review').length;
    await act(async () => { confirm('Start review'); });
    expect(calls('bots:review')).toHaveLength(before);
    expect(screen.getByTestId('review-held').textContent).toContain('Change the criteria');
    await open();
    fireEvent.change(screen.getByLabelText(/Your criteria/), { target: { value: 'Is called sum' } });
    expect(screen.getByTestId('review-costs').textContent).toContain('1 extra session now: Spec checks your criteria. Standards has reviewed this commit already.');
    await act(async () => { confirm('Start review'); });
    expect(calls('bots:review').at(-1)).toMatchObject({ criteria: ['Is called sum'] });
    expect(calls('bots:review').at(-1)).not.toHaveProperty('more');
  });

  it('E05: shows the failure of one beside the pass of the other, and what each criterion got', () => {
    const passed = { ...round, status: 'passed' as const, findings: [] };
    const failed = { ...round, id: 'rev_2', axis: 'spec' as const, criteria: [{ id: 'AC1', text: 'Adds', result: 'pass' as const, seen: 'Read it', evidence: ['a.ts:1'] }, { id: 'AC2', text: 'Is called sum', result: 'fail' as const, seen: 'It is add', evidence: ['F1'] }], findings: [{ ...round.findings[0]!, classification: 'criterion' as const, fails: ['AC2'] }] };
    const axes = [{ axis: 'standards' as const, id: 'rev_1' }, { axis: 'spec' as const, id: 'rev_2' }];
    const panel = (rounds: (typeof passed | typeof failed)[]) => {
      cleanup();
      world({ reviews: [{ jobId: 'job_aaaaaa', repair: false, used: 2, most: 9, axes, rounds }] }, [chat, free]);
      show();
      return screen.getByTestId('review-panel');
    };
    expect(panel([passed, failed]).dataset.status).toBe('changes');
    expect(screen.getByTestId('review-panel').textContent).toContain('Review: Changes needed');
    expect(screen.getByTestId('review-standards').textContent).toContain('Standards: Nothing found');
    expect(screen.getByTestId('review-spec').textContent).toMatch(/Spec: Changes needed.*MetAC1: Adds|Spec: Changes needed.*Met AC1: Adds/);
    expect(screen.getAllByTestId('review-criterion').map((row) => row.dataset.result)).toEqual(['pass', 'fail']);
    expect(screen.getByTestId('review-finding').textContent).toContain('Criterion not met');
    expect(screen.getByTestId('review-panel').textContent).toContain('A clean review of the latest commit');
    expect(panel([{ ...passed, status: 'changes' as never }, { ...failed, status: 'passed' as never, findings: [] }]).dataset.status).toBe('changes');
    expect(panel([passed, { ...failed, status: 'interrupted' as never, findings: [] }]).textContent).toContain('Review: Interrupted');
  });
});

describe('what holds a job’s change, on its card', () => {
  const pr = { url: 'https://github.com/o/r/pull/7', number: 7, state: 'open' as const, head: 'a'.repeat(40), base: 'develop', checks: 'passed' as const, merge: 'ready' as const };
  const view = (develop: VerificationView['develop'], head = pr.head): VerificationView => ({
    subject: { repository: 'o/r', pullRequest: 7, baseBranch: 'develop', headBranch: 'x', base: 'b'.repeat(40), head, draft: false }, trusted: { policySha256: 'p', helperBlob: 'h' },
    engine: { outcome: 'PASS', current: true, level: 'V1', version: null, environment: { platform: 'win32', arch: null, node: null }, reasons: [] },
    checklist: { result: 'clear', current: true, blocked: [], evidence: [], advisory: [] }, develop, requirements: [], decisions: []
  });
  const toggle = async () => { await act(async () => { fireEvent.click(screen.getByText(/^What holds this change/)); await new Promise((resolve) => setTimeout(resolve)); }); };
  const title = () => screen.getByText(/^What holds this change/).textContent;

  it('B-52: has Stop among the buttons above it while something of the job runs, and only then', () => {
    const shown = (left: string[]) => {
      const now = job({ pr, live: { next: 'you', ...(left.length ? { left } : {}) } });
      world({ bots: [bot()], jobs: [now] }, [chat, { ...work, status: 'idle' }]);
      const { unmount } = render(<JobCard job={now} />);
      const panel = screen.getByTestId('verification-panel');
      const stop = screen.queryByRole('button', { name: 'Stop' });
      expect(screen.getByRole('article').textContent?.includes('Still running: server.js'), 'and says for what').toBe(left.length > 0);
      const place = stop && !panel.contains(stop) && !!stop.closest('.bot-card-actions') && !!(stop.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING);
      unmount();
      return place;
    };
    expect(shown(['server.js'])).toBe(true);
    expect(shown([])).toBeNull();
  });

  it('is one line that claims nothing and asks nobody until it is opened, and then reads without starting anything', async () => {
    answers['bots:verification'] = () => ({ view: view('held'), at: Date.now() });
    render(<JobCard job={job({ pr })} />);
    expect(title()).toBe('What holds this change');
    expect(calls('bots:verification')).toEqual([]);
    expect(screen.queryByTestId('verification-sources')).toBeNull();
    await toggle();
    expect(title()).toBe('What holds this change: Held');
    expect([...screen.getByTestId('verification-sources').querySelectorAll('h4')].map((name) => name.textContent)).toEqual(['Engine outcome', 'Develop checklist', 'Hosted CI', 'People’s decisions']);
    expect(invoke.mock.calls).toEqual([['bots:verification', { id: 'job_aaaaaa' }]]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Read again' })); });
    expect(calls('bots:verification')).toHaveLength(2);
  });

  it('reads again for a new commit, and drops a late answer about the one before', async () => {
    const waiting: ((answer: unknown) => void)[] = [];
    answers['bots:verification'] = () => new Promise((resolve) => { waiting.push(resolve); });
    const { rerender } = render(<JobCard job={job({ pr })} />);
    await toggle();
    rerender(<JobCard job={job({ pr: { ...pr, head: 'c'.repeat(40) } })} />);
    await act(async () => undefined);
    expect(waiting).toHaveLength(2);
    await act(async () => { waiting[0]!({ view: view('ready'), at: Date.now() }); });
    expect(title()).toBe('What holds this change');
    await act(async () => { waiting[1]!({ view: view('held', 'c'.repeat(40)), at: Date.now() }); });
    expect(title()).toBe('What holds this change: Held');
    expect(screen.getByTestId('verification-panel').textContent).toContain('commit cccccccc');
  });

  it('drops what it said once CI changes, and does not show an answer about another commit than the job’s', async () => {
    const waiting: ((answer: unknown) => void)[] = [];
    answers['bots:verification'] = () => new Promise((resolve) => { waiting.push(resolve); });
    const { rerender } = render(<JobCard job={job({ pr })} />);
    await toggle();
    await act(async () => { waiting[0]!({ view: view('ready'), at: Date.now() }); });
    expect(title()).toBe('What holds this change: Ready by the develop rules');
    rerender(<JobCard job={job({ pr: { ...pr, checks: 'failed' } })} />);
    await act(async () => undefined);
    expect(title()).toBe('What holds this change');
    expect(screen.queryByTestId('verification-sources')).toBeNull();
    await act(async () => { waiting[1]!({ view: view('ready', 'd'.repeat(40)), at: Date.now() }); });
    expect(title()).toBe('What holds this change: Unknown');
    expect(screen.queryByTestId('verification-sources')).toBeNull();
    expect(screen.getByTestId('verification-panel').textContent).toContain('GitHub names commit dddddddd and the job aaaaaaaa.');
  });

  it('turns to unknown when it can’t be read, instead of keeping what it said before', async () => {
    answers['bots:verification'] = () => ({ view: view('ready'), at: Date.now() });
    render(<JobCard job={job({ pr })} />);
    await toggle();
    expect(title()).toBe('What holds this change: Ready by the develop rules');
    answers['bots:verification'] = () => { throw new Error('No access'); };
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Read again' })); });
    expect(title()).toBe('What holds this change: Unknown');
    expect(screen.getByTestId('verification-panel').textContent).toContain('No access');
    expect(screen.queryByTestId('verification-sources')).toBeNull();
    answers['bots:verification'] = () => ({ held: 'main has no verification policy.' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Read again' })); });
    expect(title()).toBe('What holds this change: Unknown');
    expect(screen.getByTestId('verification-panel').textContent).toContain('main has no verification policy.');
  });

  it('is not there without a pull request, in a plain folder or once the job ended', () => {
    for (const over of [{}, { pr, plain: true }, { pr, ended: { outcome: 'landed' as const, summary: '', at: 1 } }]) {
      render(<JobCard job={job(over)} />);
      expect(screen.queryByTestId('verification-panel')).toBeNull();
      cleanup();
    }
  });
});

describe('the jobs above a bot’s composer', () => {
  const rows = () => screen.queryAllByTestId('ongoing-job').map((row) => `${row.dataset.status}: ${row.querySelector('.ongoing-desc')?.textContent}`);

  it('shows an open job while the bot itself is idle, follows it live, and lets it go once it is over', () => {
    const { container } = render(<OngoingActivityStrip session={chat} />);
    expect(chat.status).toBe('idle');
    expect(rows()).toEqual(['working: Stop the flicker']);
    expect(screen.getByTestId('ongoing-job').textContent).toMatch(/Working.*app · Started 3m ago/);
    act(() => { useStore.setState({ sessions: [chat, { ...work, status: 'awaiting' }] }); });
    expect(rows()).toEqual(['needs-you: Stop the flicker']);
    expect(screen.getByTestId('ongoing-job').textContent).toContain('It has a question. Open its session and answer it.');
    act(() => { useBots.setState({ jobs: [job({ ended: { outcome: 'landed', summary: '', at: 1 }, cleanup: { state: 'pending', at: 1 } })] }); });
    expect(rows()).toEqual(['cleaning: Stop the flicker']);
    act(() => { useBots.setState({ jobs: [job({ ended: { outcome: 'landed', summary: '', at: 1 }, cleanup: { state: 'done', at: 1 } })] }); });
    expect(container.innerHTML).toBe('');
  });

  it('puts what needs you first, leaves out other bots, and folds many jobs without hiding that one needs you', () => {
    const attention = { kind: 'limit', text: 'It has gone back and forth ten times.', at: 1 } as const;
    world({ jobs: [
      job({ createdAt: 30 }), job({ id: 'job_b', title: 'Waits its turn', sessionIds: [], createdAt: 40 }), job({ id: 'job_c', title: 'Asks you', attention, createdAt: 10 }),
      job({ id: 'job_d', botId: 'other', title: 'Not this bot’s' }), job({ id: 'job_e', botId: 'other', title: 'Nor this', createdAt: 1 })
    ] });
    const { rerender } = render(<OngoingActivityStrip session={chat} />);
    expect(rows()).toEqual(['needs-you: Asks you', 'working: Stop the flicker', 'queued: Waits its turn']);
    const toggle = screen.getByTestId('ongoing-jobs-toggle');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(toggle);
    expect(rows()).toEqual([]);
    expect(toggle.textContent).toBe('Jobs31 needs youNothing new since you wrote');
    rerender(<OngoingActivityStrip session={{ ...chat, id: 's_other', bot: { botId: 'other', role: 'chat' } }} />);
    expect(rows(), 'folding one bot’s jobs folds no other’s').toHaveLength(2);
  });

  const row = (title: string) => screen.getByText(title).closest<HTMLElement>('[data-testid="ongoing-job"]')!;
  const offers = (element: HTMLElement) => within(element).queryAllByRole('button').filter((button) => !button.hasAttribute('aria-expanded')).map((button) => button.textContent);

  it('says and offers what the card does, whatever the state of the job', () => {
    const pr = { url: 'https://github.com/o/r/pull/12', number: 12, state: 'open', head: 'a', base: 'main', checks: 'passed', merge: 'ready' } as const;
    const ended = { outcome: 'landed', summary: '', at: 1 } as const;
    const states: [Partial<BotJob>, SessionMeta['status'], string[]][] = [
      [{}, 'running', ['Open session', 'Stop', 'Merge when ready', 'Drop']],
      [{ mayMerge: true, pr }, 'idle', ['Open session', 'PR 12', 'Review', 'Ask me first', 'Drop']],
      [{ sessionIds: [] }, 'idle', ['Merge when ready', 'Drop']],
      [{ sessionIds: [], attention: { kind: 'start', text: 'No worktree.', at: 1 } }, 'idle', ['Merge when ready', 'Try again', 'Drop']],
      [{ ended, cleanup: { state: 'blocked', reason: 'A file is open.', at: 1 } }, 'idle', ['Open session', 'Clean up again']],
      [{ ended, cleanup: { state: 'blocked', why: 'stuck', reason: 'Restart Vocs Code.', at: 1 } }, 'idle', ['Open session']],
      [{ ended, discard: true, cleanup: { state: 'blocked', why: 'open', reason: 'A program has it open.', at: 1 } }, 'idle', ['Open session', 'Keep work', 'Clean up again']],
      [{ ended, cleanup: { state: 'blocked', why: 'large', reason: 'Too big.', at: 1 } }, 'idle', ['Open session', 'Keep work', 'Clean up again']]
    ];
    for (const [over, status, expected] of states) {
      world({ jobs: [job(over)] }, [chat, { ...work, status }]);
      const { unmount } = render(<><OngoingActivityStrip session={chat} /><JobCard job={job(over)} /></>);
      const [strip, card] = [screen.getByTestId('ongoing-job'), screen.getByTestId('bot-job')];
      expect(offers(strip)).toEqual(expected);
      // Only the card has room for what is set once.
      expect(offers(card).filter((name) => name !== 'Review automatically')).toEqual(expected);
      expect(offers(card).includes('Review automatically')).toBe(!over.ended);
      expect(strip.querySelector('.bot-card-detail')?.textContent).toBe(card.querySelector('.bot-card-detail')?.textContent);
      unmount();
    }
  });

  it('acts on the job from its buttons, asks before dropping, and waits for one action to end', async () => {
    let finish: (value: { message: string }) => void = () => undefined;
    answers['bots:job'] = () => new Promise((resolve) => { finish = resolve; });
    render(<><OngoingActivityStrip session={chat} /><ConfirmHost /></>);
    const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
    for (const [name, action] of [['Stop', 'stop'], ['Merge when ready', 'merge']] as const) {
      await press(name);
      expect(calls('bots:job').at(-1)).toEqual({ id: 'job_aaaaaa', action });
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Drop' }).disabled).toBe(true);
      await act(async () => { finish({ message: 'Done' }); });
    }
    await press('Drop');
    expect(calls('bots:job')).toHaveLength(2);
    await press('Drop job');
    expect(calls('bots:job').at(-1)).toEqual({ id: 'job_aaaaaa', action: 'drop' });
    await act(async () => { finish({ message: 'Dropped' }); });
    await press('Open session');
    expect(useStore.getState().activeId).toBe('s_job');
  });

  it('opens each of several jobs on its own, and by itself once one needs you', () => {
    const other = session('s_b', { status: 'running' });
    world({ jobs: [job(), job({ id: 'job_b', title: 'Second', sessionIds: ['s_b'], createdAt: 1 })] }, [chat, work, other]);
    render(<OngoingActivityStrip session={chat} />);
    const toggle = (title: string) => within(row(title)).getByRole('button', { expanded: offers(row(title)).length > 0 });
    expect([offers(row('Stop the flicker')), offers(row('Second'))]).toEqual([[], []]);
    fireEvent.click(toggle('Stop the flicker'));
    expect(offers(row('Stop the flicker'))).toEqual(['Open session', 'Stop', 'Merge when ready', 'Drop']);
    expect(offers(row('Second'))).toEqual([]);
    fireEvent.click(toggle('Second'));
    fireEvent.click(toggle('Second'));
    act(() => { useStore.setState({ sessions: [chat, work, { ...other, status: 'awaiting' }] }); });
    expect(offers(row('Second')), 'closed while it worked, open now that it asks').toEqual(['Open session', 'Merge when ready', 'Drop']);
    fireEvent.click(toggle('Second'));
    expect(offers(row('Second'))).toEqual([]);
  });

  it('tells the transcript its height, and that it is gone, so the next one is followed too', () => {
    vi.stubGlobal('ResizeObserver', class { constructor(private readonly report: () => void) {} observe() { this.report(); } disconnect() {} });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(92);
    try {
      const heights: number[] = [];
      const follow = (height: number) => { heights.push(height); };
      render(<OngoingActivityStrip session={chat} onJobsHeight={follow} />);
      act(() => { useBots.setState({ jobs: [] }); });
      act(() => { useBots.setState({ jobs: [job({ id: 'job_b' })] }); });
      expect(heights).toEqual([92, 0, 92]);
    } finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); }
  });

  it('keeps the bot’s own background work beside its jobs', () => {
    render(<OngoingActivityStrip session={{ ...chat, ongoing: [{ id: 'a', kind: 'subagent', agent: 'Explore', runId: 'a', label: 'Read the code', startedAt: 1 }] }} />);
    expect(screen.getByTestId('ongoing-autonomous').textContent).toContain('Background Explore running');
    expect(rows()).toEqual(['working: Stop the flicker']);
  });

  it('adds nothing to other sessions, the session of a job, or a conversation that was put away', () => {
    for (const other of [session('s_plain'), work, { ...chat, archived: true }]) {
      const { container, unmount } = render(<OngoingActivityStrip session={other} />);
      expect(container.innerHTML, other.id).toBe('');
      unmount();
    }
  });
});

describe('a bot’s own pages', () => {
  it('leaves out what does not apply to a conversation, and a job’s session leads back to its bot', async () => {
    const view = render(<Header session={chat} />);
    for (const name of ['Switch harness', 'Fork session', 'Archive session', 'Open session folder']) expect(screen.queryByRole('button', { name })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Bot settings' }));
    expect(useBots.getState().editor).toEqual({ botId: 'dev' });
    view.unmount();
    render(<Header session={work} />);
    for (const name of ['Switch harness', 'Archive session', 'Bot settings']) expect(screen.queryByRole('button', { name })).toBeNull();
    await act(async () => { fireEvent.click(screen.getByTitle('Back to Desktop Dev')); });
    expect(calls('bots:open')).toEqual([{ id: 'dev' }]);
  });

  it('offers effort and nothing else that its settings decide', () => {
    render(<SessionControls session={{ ...chat, activeModel: { provider: 'anthropic', model: 'claude-opus-5-6' } }} />);
    fireEvent.click(screen.getByRole('button', { name: /^Effort/ }));
    expect(screen.queryByText(/Full access|Ask/)).toBeNull();
    expect(screen.getByText('Effort')).toBeTruthy();
  });

  it('names the bot in the composer, and keeps shell lines and project commands out of its chat', async () => {
    render(<Composer session={chat} />);
    const box = screen.getByPlaceholderText('Message Desktop Dev…');
    for (const line of ['!rm -rf x', '/merge main', '/goal ship it']) {
      fireEvent.change(box, { target: { value: line } });
      await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
      expect(useStore.getState().toasts.at(-1)?.text).toContain('not in a bot’s chat');
    }
    expect(calls('sessions:send').concat(calls('git:merge'), calls('sessions:goal'))).toEqual([]);
    fireEvent.change(box, { target: { value: 'Fix the flicker' } });
    await act(async () => { fireEvent.keyDown(box, { key: 'Enter' }); });
    expect(calls('sessions:send')).toMatchObject([{ id: 's_chat', input: { text: 'Fix the flicker' } }]);
  });

  it('shows jobs by what they need, and a memory you can add, change and remove', async () => {
    world({
      bots: [bot({ memory: [{ id: 'mem_1', text: 'Be brief.', by: 'bot', at: 1 }] })],
      jobs: [job(), job({ id: 'job_bbbbbb', title: 'Pick a colour', sessionIds: [], attention: { kind: 'start', text: 'It could not start.', at: 1 } }), job({ id: 'job_cccccc', title: 'Old', sessionIds: [], ended: { outcome: 'landed', summary: 'x', at: 1 }, cleanup: { state: 'done', at: 1 }, mergedBy: 'bot' })]
    });
    render(<RightPanel session={chat} gitPanelCache={new GitPanelCache()} />);
    const panel = await screen.findByTestId('bot-jobs');
    const titles = (name: string) => within(within(panel).getByRole('region', { name })).getAllByRole('article').map((card) => card.getAttribute('aria-label'));
    expect([titles('Needs you'), titles('Open'), titles('Ended')]).toEqual([['Job: Pick a colour'], ['Job: Stop the flicker'], ['Job: Old']]);
    expect(within(panel).getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(panel.textContent).toContain('Merged 1 · by itself 1');
    expect(screen.queryByRole('button', { name: /Terminal|Changes/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Memory/ }));
    const memory = await screen.findByLabelText('Memory from the bot');
    fireEvent.change(memory, { target: { value: 'Be very brief.' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    fireEvent.change(memory, { target: { value: ' ' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove' })); });
    fireEvent.change(screen.getByLabelText('Add a memory'), { target: { value: 'No Friday merges.' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Add' })); });
    expect(calls('bots:memory')).toEqual([{ id: 'dev', text: 'Be very brief.', memoryId: 'mem_1' }, { id: 'dev', text: ' ', memoryId: 'mem_1' }, { id: 'dev', text: 'No Friday merges.' }]);
  });
});

describe('making and changing a bot', () => {
  const field = (dialog: HTMLElement, name: string | RegExp) => within(dialog).getByLabelText(name);

  it('B-01: needs a name and a project, then opens the new bot', async () => {
    render(<BotDialogs />);
    act(() => editBot());
    const dialog = await screen.findByRole('dialog', { name: 'New bot' });
    const create = within(dialog).getByRole('button', { name: 'Create bot' }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.change(field(dialog, 'Name'), { target: { value: '  Site Keeper ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Only these' }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'app' }));
    expect(create.disabled, 'no project ticked').toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'site' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pi' }));
    answers['bots:create'] = (profile) => bot(profile);
    await act(async () => { fireEvent.click(create); });
    expect(calls('bots:create')).toMatchObject([{ name: 'Site Keeper', projects: ['C:/work/site'], harness: 'pi', merge: 'ask', proactivity: 'suggest', permissionMode: 'full-auto', effort: 'medium', hours: { from: 8, to: 20 } }]);
    await waitFor(() => expect(calls('bots:open')).toEqual([{ id: 'dev' }]));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('B-55: updates the local branch after a merge unless told not to, and says how', async () => {
    render(<BotDialogs />);
    act(() => editBot('dev'));
    const dialog = await screen.findByRole('dialog');
    const choice = field(dialog, /After a merge/) as HTMLSelectElement;
    expect(choice.selectedOptions[0]!.textContent).toBe('Update my local branch (default)');
    expect(dialog.textContent).toContain('After a merge, that branch is brought up to date, never over your own changes.');
    answers['bots:update'] = () => bot();
    fireEvent.change(choice, { target: { value: 'leave' } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: /^Save/ })); });
    expect(calls('bots:update')).toMatchObject([{ profile: { afterMerge: 'leave' } }]);
  });

  it('N11: proposes the draft rule of a project with its source, and keeps it only once it is chosen', async () => {
    useStore.setState({ settings: { ...settings, folders: ['C:/work/app', 'C:/work/site'] } });
    answers['bots:draftRules'] = () => [{ root: 'C:/work/app', file: 'AGENTS.md', says: 'Keep the PR a draft while proof is missing.' }];
    render(<BotDialogs />);
    act(() => editBot());
    const list = await screen.findByTestId('bot-pull-requests');
    await waitFor(() => expect(list.textContent).toContain('AGENTS.md says: “Keep the PR a draft while proof is missing.”'));
    expect(within(list).getAllByRole('combobox').map((box) => (box as HTMLSelectElement).value)).toEqual(['', '']);
    expect(calls('settings:update')).toEqual([]);
    await act(async () => { fireEvent.click(within(list).getByRole('button', { name: 'Use drafts' })); });
    expect(calls('settings:update')).toEqual([{ folderSessionDefaults: { 'C:/work/app': { pullRequests: 'draft' } } }]);
    await act(async () => { fireEvent.change(within(list).getByLabelText('app'), { target: { value: '' } }); });
    expect(calls('settings:update').at(-1)).toEqual({ folderSessionDefaults: { 'C:/work/app': {} } });
  });

  describe('adding a project from the dialog', () => {
    const open = async (id?: string) => {
      render(<BotDialogs />);
      act(() => editBot(id));
      return screen.findByRole('dialog', { name: id ? 'Desktop Dev settings' : 'New bot' });
    };
    const add = (dialog: HTMLElement) => act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Add project' })); });
    const ticked = (dialog: HTMLElement) => within(dialog).getAllByRole('checkbox').filter((box) => (box as HTMLInputElement).checked).map((box) => box.closest('label')!.textContent);
    const picks = (path: string | null) => { answers['app:pickFolder'] = () => ({ path }); };

    it('registers the folder and ticks it, keeping what was typed', async () => {
      useStore.setState({ settings: { ...settings, folders: [] } });
      const dialog = await open();
      fireEvent.change(field(dialog, 'Name'), { target: { value: 'Site Keeper' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Only these' }));
      expect(dialog.textContent).not.toContain('in the sidebar');
      picks('C:/work/new');
      await add(dialog);
      expect(calls('settings:update')).toEqual([{ folders: ['C:/work/new'], recentProjects: ['C:/work/new'] }]);
      expect(ticked(dialog)).toEqual(['new']);
      expect((field(dialog, 'Name') as HTMLInputElement).value).toBe('Site Keeper');
      expect((within(dialog).getByRole('button', { name: 'Create bot' }) as HTMLButtonElement).disabled).toBe(false);
    });

    it('only ticks a project it already has, and a cancelled picker changes nothing', async () => {
      const dialog = await open();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Only these' }));
      picks(null);
      await add(dialog);
      expect(ticked(dialog)).toEqual(['app']);
      picks('C:/work/site');
      await add(dialog);
      await add(dialog);
      expect(ticked(dialog)).toEqual(['app', 'site']);
      expect(calls('settings:update')).toEqual([]);
    });

    it('leaves All projects selected, also in an existing bot\'s settings', async () => {
      const dialog = await open('dev');
      picks('C:/work/new');
      await add(dialog);
      expect(useStore.getState().settings!.folders).toEqual(['C:/work/app', 'C:/work/site', 'C:/work/new']);
      expect(within(dialog).getByRole('button', { name: 'All projects' }).getAttribute('aria-pressed')).toBe('true');
    });

    it('is not offered where the folder picker cannot be opened', async () => {
      (window.harness as { can?: (channel: string) => boolean }).can = (channel) => channel !== 'app:pickFolder';
      try {
        const dialog = await open();
        expect(within(dialog).queryByRole('button', { name: 'Add project' })).toBeNull();
      } finally {
        delete (window.harness as { can?: unknown }).can;
      }
    });
  });

  it('B-46: says that jobs follow its effort unless you ask', async () => {
    render(<BotDialogs />);
    act(() => editBot('dev'));
    const dialog = await screen.findByRole('dialog', { name: 'Desktop Dev settings' });
    expect(dialog.textContent).toContain('For its chat and its jobs. A job gets another level only if you ask for it.');
  });

  it('B-54: shows the default context limits to a new bot and to one saved without any, and saves a choice', async () => {
    const limits = (dialog: HTMLElement) => ['Context limit, chat', 'Context limit, jobs'].map((label) => field(dialog, new RegExp(`^${label}`)) as HTMLSelectElement);
    const { unmount } = render(<BotDialogs />);
    act(() => editBot());
    const fresh = await screen.findByRole('dialog', { name: 'New bot' });
    expect(limits(fresh).map(({ value, selectedOptions }) => [value, selectedOptions[0]?.text])).toEqual([['250k', '250k tokens (default)'], ['300k', '300k tokens (default)']]);
    expect([...limits(fresh)[0]!.options].map(({ value }) => value)).toEqual(['100k', '150k', '200k', '250k', '300k', '500k', '50%', '75%', '90%', 'app']);
    fireEvent.change(field(fresh, 'Name'), { target: { value: 'Keeper' } });
    fireEvent.change(limits(fresh)[1]!, { target: { value: 'app' } });
    answers['bots:create'] = (profile) => bot(profile);
    await act(async () => { fireEvent.click(within(fresh).getByRole('button', { name: 'Create bot' })); });
    expect(calls('bots:create')).toMatchObject([{ name: 'Keeper', jobContextLimit: 'app' }]);
    unmount();

    world({ bots: [bot({ jobContextLimit: '150k' })] });
    render(<BotDialogs />);
    act(() => editBot('dev'));
    const dialog = await screen.findByRole('dialog', { name: 'Desktop Dev settings' });
    expect(limits(dialog).map(({ value }) => value)).toEqual(['250k', '150k']);
    fireEvent.change(limits(dialog)[0]!, { target: { value: '100k' } });
    answers['bots:update'] = ({ profile }) => profile;
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })); });
    expect((calls('bots:update') as [{ profile: Bot }])[0].profile).toMatchObject({ contextLimit: '100k', jobContextLimit: '150k' });
  });

  it('leaves out an effort the chosen model does not have', async () => {
    const plain = { provider: 'anthropic', id: 'claude-haiku', displayName: 'Haiku', supportedEfforts: [] };
    world({ bots: [bot({ effort: 'medium', model: { provider: 'anthropic', model: 'claude-haiku' } })] });
    useStore.setState({ modelCatalog: { claude: { models: [plain], loading: false } } } as never);
    render(<BotDialogs />);
    act(() => editBot('dev'));
    const dialog = await screen.findByRole('dialog', { name: 'Desktop Dev settings' });
    answers['bots:update'] = ({ profile }) => profile;
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })); });
    expect((calls('bots:update') as [{ profile: Bot }])[0].profile).not.toHaveProperty('effort');
  });

  it('keeps the form open with the reason when a change is refused', async () => {
    world({ bots: [bot({ model: { provider: 'anthropic', model: 'one' } })] });
    render(<BotDialogs />);
    act(() => editBot('dev'));
    const dialog = await screen.findByRole('dialog', { name: 'Desktop Dev settings' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Pi' }));
    fireEvent.change(field(dialog, /^Merging/), { target: { value: 'auto' } });
    answers['bots:update'] = () => { throw new Error('Error invoking remote method \'bots:update\': Error: This bot is in the middle of a turn.'); };
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })); });
    expect(within(dialog).getByRole('alert').textContent).toBe('This bot is in the middle of a turn.');
    const [{ profile }] = calls('bots:update') as [{ profile: Bot }];
    expect(profile).toMatchObject({ harness: 'pi', merge: 'auto' });
    expect(profile, 'another harness cannot keep the old one’s model').not.toHaveProperty('model');
  });
});

it('B-23: starts with only the safe leftovers ticked, warns about the rest, and says what stayed', async () => {
  const item = (id: string, over: object) => ({ id, kind: 'worktree', path: `C:/work/app/.vocs-code/worktrees/${id}`, head: 'a'.repeat(40), safe: false, detail: '3 commits that never landed', ...over });
  answers['bots:scanLeftovers'] = () => ({ id: 'scan', root: 'C:/work/app', inUse: 2, items: [item('done', { safe: true, detail: 'Everything in it is already in main', ignored: ['node_modules'] }), item('today', { safe: true, recent: true }), item('idea', {}), item('locked', { safe: true, blocked: 'Locked by Git' })] });
  answers['bots:removeLeftovers'] = () => [{ id: 'done', ok: true }, { id: 'idea', ok: false, detail: 'Something is still using this folder.' }];
  render(<><BotDialogs /><ConfirmHost /></>);
  act(() => reviewLeftovers('C:/work/app'));
  const dialog = await screen.findByRole('dialog', { name: 'Leftovers in app' });
  const box = async (name: string) => await within(dialog).findByRole('checkbox', { name }) as HTMLInputElement;
  expect((await box('today')).checked, 'somebody may be using it').toBe(false);
  expect([(await box('done')).checked, (await box('idea')).checked, (await box('locked')).checked, (await box('locked')).disabled]).toEqual([true, false, false, true]);
  expect(dialog.textContent).toContain('also deletes node_modules');
  fireEvent.click(await box('idea'));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Remove 2' }));
  expect(await screen.findByText(/1 of them holds work that never landed/)).toBeTruthy();
  await act(async () => { confirm('Remove'); });
  expect(calls('bots:removeLeftovers')).toEqual([{ scanId: 'scan', ids: ['done', 'idea'] }]);
  await waitFor(() => expect(within(dialog).getByRole('status').textContent).toContain('Removed 1. 1 stayed'));
  expect(dialog.textContent).toContain('Something is still using this folder.');
  expect(within(dialog).queryByRole('checkbox', { name: 'done' })).toBeNull();
  // What went can come back, from here: no job card shows it.
  const point = { id: 'rp_1', root: 'C:/work/app', ref: 'r', sha: 'a', branch: 'job/squashed', uncommitted: false, label: 'x', at: Date.now(), expiresAt: Date.now() + 1e9 };
  act(() => useBots.setState({ restore: [point, { ...point, id: 'rp_2', jobId: 'job_aaaaaa', branch: 'job/of-a-job' }, { ...point, id: 'rp_3', root: 'C:/work/site', branch: 'job/elsewhere' }] }));
  expect(within(dialog).getByText(/^Removed in the last 30 days/).textContent).toContain('1');
  answers['bots:restore'] = () => ({ branch: 'job/squashed' });
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Restore branch' })); });
  expect(calls('bots:restore')).toEqual([{ id: 'rp_1' }]);
});

describe('a usage limit', () => {
  const resetsAt = Date.now() + 2 * 3_600_000;
  const at = new Date(resetsAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const line = `Paused: usage limit · continues at ${at}`;
  const quiet = [chat, { ...work, status: 'idle' as const }];
  const stopped = (limit: BotJob['limit'] = { resetsAt }) => job({ paused: { at: 1, sessions: ['s_job'] }, limit });
  const buttons = (card: HTMLElement) => within(card).getAllByRole('button').map((button) => button.textContent);

  it.each([
    ['a helper, until the reset', { resetsAt }, true, 'background', `${line} · Working in the background`, '1 job working in the background'],
    ['a helper, after it', {}, true, 'background', 'Paused: usage limit · continues once its background work is done · Working in the background', '1 job working in the background'],
    ['a command that nobody waits for', { resetsAt }, false, 'paused', `${line} · Working in the background`, `Paused until ${at} · usage limit`],
    ['a helper, when it needs the user', { needsYou: 'credits' as const }, true, 'needs-you', 'Out of paid usage.', 'Needs you: Stop the flicker']
  ])('B-33, B-37: names what still runs in a paused job and can stop it: %s', (_what, limit, waits, status, detail, short) => {
    const item = { id: 'subagent:1', kind: waits ? 'subagent' as const : 'task' as const, ...(waits ? {} : { detail: 'local_bash' }), label: 'Review the diff', startedAt: Date.now() - 600_000 };
    const sessions = [chat, { ...work, status: 'idle' as const, ongoing: [item] }];
    world({ jobs: [stopped(limit)] }, sessions);
    render(<JobCard job={stopped(limit)} />);
    const card = screen.getByTestId('bot-job');
    expect(card.dataset.status).toBe(status);
    expect(card.textContent).toContain(detail);
    expect(card.textContent).toContain('Review the diff');
    expect(buttons(card)).toEqual(expect.arrayContaining(['Stop', 'Continue now']));
    expect(summarize(useBots.getState().bots[0]!, [stopped(limit)], sessions).line).toBe(short);
  });

  it('B-37: shows on the card, in the strip and in the sidebar when a job goes on, and lets the user decide', async () => {
    world({ jobs: [stopped()] }, quiet);
    answers['bots:job'] = ({ action }) => ({ message: action });
    render(<><Sidebar /><OngoingActivityStrip session={chat} /><JobCard job={stopped()} /></>);
    for (const place of ['bot-job', 'ongoing-job', 'bot-job-row']) expect(screen.getByTestId(place).dataset.status).toBe('paused');
    expect(screen.getByTestId('bot-job').textContent).toContain(`Paused`);
    for (const place of ['bot-job', 'ongoing-job']) expect(screen.getByTestId(place).textContent).toContain(line);
    // The sidebar cuts a line short, so there the time comes first.
    expect(screen.getByTestId('bot-row').textContent).toContain(`Paused until ${at} · usage limit`);
    expect(screen.getByTestId('bot-job-row').title).toContain(line);
    // Neither an error nor something that wants the user.
    expect(screen.getByTestId('bot-row').dataset.status).toBe('idle');
    expect(screen.getByTestId('ongoing-jobs').dataset.needs).toBeUndefined();
    const card = screen.getByTestId('bot-job');
    expect(buttons(card)).toEqual(['Open session', 'Review automatically', 'Continue now', 'Don’t continue', 'Merge when ready', 'Drop']);
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Continue now' })); });
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Don’t continue' })); });
    expect(calls('bots:job')).toEqual([{ id: 'job_aaaaaa', action: 'continue' }, { id: 'job_aaaaaa', action: 'hold' }]);
  });

  it('says when the time is unknown, when it waits for the user, and when a queued job starts', () => {
    const triesAt = resetsAt;
    for (const [entry, text, offers] of [
      [stopped({ triesAt }), `reset time unknown, tries again at ${at}`, ['Continue now', 'Don’t continue']],
      [stopped({ resetsAt, off: true }), 'won’t continue by itself', ['Continue now']],
      [stopped({ triesAt, needsYou: 'credits' }), 'Out of paid usage.', ['Continue now', 'Don’t continue']],
      [job({ sessionIds: [], limit: { resetsAt } }), `Queued · usage limit · starts at ${at}`, ['Start now']]
    ] as const) {
      world({ jobs: [entry] }, quiet);
      const { unmount } = render(<JobCard job={entry} />);
      expect(screen.getByTestId('bot-job').textContent).toContain(text);
      expect(buttons(screen.getByTestId('bot-job')).filter((name) => /now|Don’t/.test(name ?? ''))).toEqual(offers);
      unmount();
    }
    expect(summarize(bot(), [stopped({ triesAt, needsYou: 'credits' })], quiet)).toMatchObject({ needs: 1, line: 'Needs you: Stop the flicker' });
  });

  it('shows in the bot’s own chat, with the same two choices', async () => {
    world({ bots: [bot({ limit: { resetsAt } })], jobs: [] }, quiet);
    answers['bots:limit'] = ({ action }) => ({ message: action });
    const { rerender } = render(<><Sidebar /><OngoingActivityStrip session={{ ...chat, status: 'running' }} /></>);
    expect(screen.queryByTestId('bot-limit')).toBeNull();
    rerender(<><Sidebar /><OngoingActivityStrip session={chat} /></>);
    expect(screen.getByTestId('bot-limit').textContent).toContain(line);
    expect(screen.getByTestId('bot-row').textContent).toContain(`Paused until ${at}`);
    await act(async () => confirm('Continue now'));
    await act(async () => confirm('Don’t continue'));
    expect(calls('bots:limit')).toEqual([{ id: 'dev', action: 'continue' }, { id: 'dev', action: 'hold' }]);
  });
});

describe('an ended job that keeps its work', () => {
  const asks = job({ id: 'job_asks', title: 'Forgot some files', sessionIds: [], createdAt: 5, ended: { outcome: 'finished', summary: 'x', at: 1 }, cleanup: { state: 'blocked', why: 'files', reason: '2 files were never committed: a, b. Choose whether to keep or remove them.', at: 1 } });
  const idle = { ...work, status: 'idle' as const };

  it('counts nowhere as needing you: not above the composer, in the sidebar or in the panel', async () => {
    world({ jobs: [kept()] }, [chat, idle]);
    const strip = render(<OngoingActivityStrip session={chat} />);
    expect(strip.container.innerHTML).toBe('');
    act(() => { useBots.setState({ jobs: [kept(), asks] }); });
    expect(screen.getAllByTestId('ongoing-job').map((row) => row.dataset.jobId), 'one that does need you is still there').toEqual(['job_asks']);
    strip.unmount();

    expect(summarize(bot(), [kept()], [chat, idle])).toMatchObject({ needs: 0, line: 'Idle' });
    expect(summarize(bot(), [kept(), asks], [chat, idle])).toMatchObject({ needs: 1, line: 'Needs you: Forgot some files' });

    act(() => { useBots.setState({ jobs: [kept()] }); });
    const side = render(<Sidebar />);
    expect(screen.getByTestId('bot-row').getAttribute('data-status')).toBe('idle');
    expect(screen.queryByTitle(/waiting for you/)).toBeNull();
    if (screen.queryByTestId('bot-ended') === null) fireEvent.click(screen.getByTestId('bot-fold'));
    await waitFor(() => expect(screen.queryByTestId('bot-ended')).toBeTruthy());
    fireEvent.click(screen.getByTestId('bot-ended'));
    const row = screen.getByTestId('bot-job-row');
    expect([row.dataset.status, row.getAttribute('aria-level'), row.getAttribute('aria-label')]).toEqual(['kept', '3', 'Stop the flicker, Work kept']);
    side.unmount();

    render(<RightPanel session={chat} gitPanelCache={new GitPanelCache()} />);
    const panel = await screen.findByTestId('bot-jobs');
    expect(within(panel).queryByRole('region', { name: 'Needs you' })).toBeNull();
    const card = within(within(panel).getByRole('region', { name: 'Ended' })).getByRole('article');
    expect(card.textContent).toContain('Work keptapp · Finished · Not merged: 11 commits are kept in its folder and branch.');
  });

  it('stays in the list however many jobs ended after it', () => {
    const later = Array.from({ length: 30 }, (_, n) => job({ id: `job_l${n}`, title: `Later ${n}`, createdAt: 1000 + n, ended: { outcome: 'landed', summary: '', at: 1 }, cleanup: { state: 'done', at: 1 } }));
    const shown = endedJobs([...later.toReversed(), kept({ createdAt: 1 })]);
    expect(shown).toHaveLength(20);
    expect(shown.slice(0, 2).map(({ title }) => title)).toEqual(['Stop the flicker', 'Later 29']);
  });

  it('is removed only after saying exactly what goes and what is kept', async () => {
    world({ jobs: [kept()] }, [chat, idle]);
    answers['bots:jobWork'] = () => ({ folders: ['C:/work/app/.vocs-code/worktrees/flicker'], branches: ['vocscode/flicker'], commits: 11, files: ['notes.md', 'plan.md'], agreed: ['seen'] });
    answers['bots:job'] = () => ({ message: 'Removed. What it had is kept for 30 days.' });
    render(<><JobCard job={kept()} /><ConfirmHost /></>);
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['Open session', 'Remove kept work']);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove kept work' })); });
    const dialog = screen.getByTestId('bot-removes');
    expect([...dialog.querySelectorAll('li')].map((line) => line.textContent)).toEqual(['the folder C:/work/app/.vocs-code/worktrees/flicker', 'the branch vocscode/flicker', '11 commits that are not merged', '2 uncommitted files: notes.md, plan.md']);
    expect(dialog.textContent).toContain('A restore point keeps the commits and uncommitted files for 30 days');
    expect(calls('bots:job')).toEqual([]);
    await act(async () => { confirm('Cancel'); });
    expect(calls('bots:job')).toEqual([]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove kept work' })); });
    await act(async () => { confirm('Remove work'); });
    expect(calls('bots:job')).toEqual([{ id: 'job_aaaaaa', action: 'remove', agreed: ['seen'] }]);
    expect(useStore.getState().toasts.at(-1)?.text).toBe('Removed. What it had is kept for 30 days.');
  });
});

describe('what waits for you, above the message box', () => {
  const pr = { url: 'https://github.com/o/r/pull/7', number: 7, state: 'open' as const, head: 'a'.repeat(40), base: 'main', checks: 'passed' as const, merge: 'ready' as const };
  const asked = (over: Partial<BotDecision> = {}): BotDecision => ({
    id: 'dec_aaaaaa', botId: 'dev', question: 'Fix the cache?', why: 'It is slow.', recommended: 0, state: 'open', at: 1,
    options: [{ label: 'Fix it now', does: 'Starts a fix today.', starts: { projectRoot: 'C:/work/app', title: 'Fix the cache' }, effort: 'high' }, { label: 'Leave it', does: 'Nothing happens.' }], ...over
  });
  const merging = job({ id: 'job_bbbbbb', title: 'Ship it', pr, sessionIds: ['s_ship'], mergeRequest: { head: pr.head, base: 'main', summary: 'Ready.', at: 2, cardId: 'i_merge', reason: 'It asks.' } });

  it('shows questions, merges and questions of jobs together, with the buttons there and only there', async () => {
    answers['git:mergePreview'] = () => ({ head: pr.head, base: 'main', branch: 'x', drafts: { SQUASH: { title: 'T', body: '' } } });
    world({ decisions: [asked(), asked({ id: 'dec_other', botId: 'other' }), asked({ id: 'dec_old', state: 'answered' })], jobs: [job(), merging] }, [chat, { ...work, status: 'awaiting', updatedAt: 3 }]);
    const card = (extra: object) => ({ id: 'i_merge', kind: 'info', level: 'info', ts: 1, text: 'x', ...extra }) as TranscriptItem;
    const request = { sessionId: 's_chat', source: 'tool' as const, url: pr.url, head: pr.head, base: 'main', summary: 'Ready.', reason: 'It asks.' };
    await act(async () => { render(<>{[card({ mergeRequest: request }), card({ id: 'i_dec', botDecision: 'dec_aaaaaa' })].map((item) => <Item key={item.id} item={item} sessionId="s_chat" canEdit showThinking onImageExpand={() => undefined} />)}<BotDecisions session={chat} /></>); });
    expect(screen.getByRole('status', { name: '' }).textContent).toBe('3 decisions wait for you');
    const place = within(screen.getByTestId('bot-decisions'));
    expect(place.getAllByRole('listitem').map((row) => row.getAttribute('data-testid'))).toEqual(['bot-decision', 'bot-decision-merge', 'bot-decision-job']);
    expect(screen.getAllByRole('button', { name: 'Confirm squash and merge' })).toHaveLength(1);
    expect(place.getByRole('button', { name: 'Confirm squash and merge' })).toBeTruthy();
    expect(screen.getByTestId('bot-decision-card').textContent).toContain('Answer it above the message box.');
    expect(summarize(bot(), [job(), merging], [chat, { ...work, status: 'awaiting' }], useBots.getState().decisions)).toMatchObject({ needs: 3, line: 'Needs you: Fix the cache?' });
    await act(async () => { fireEvent.click(place.getByRole('button', { name: 'Open session' })); });
    expect(useStore.getState().activeId).toBe('s_job');
  });

  it('says in full what a choice does and allows, and sends it with one click', async () => {
    world({ decisions: [asked()] });
    render(<BotDecisions session={chat} />);
    const choice = screen.getByRole('button', { name: 'Fix it now Recommended', description: /Starts a fix today\..*Starts a job in app: “Fix the cache”, at high effort/ });
    await act(async () => { fireEvent.click(choice); });
    expect(calls('bots:decision')).toEqual([{ id: 'dec_aaaaaa', answer: { chosen: [0] } }]);
    expect((choice as HTMLButtonElement).disabled, 'locked until it is saved').toBe(true);
    act(() => useBots.setState({ decisions: [asked({ state: 'answered', answer: { chosen: [0] } })] }));
    expect(screen.queryByTestId('bot-decisions')).toBeNull();
  });

  it('takes own words, several choices, and a dismissal', async () => {
    world({ decisions: [asked({ many: true }), asked({ id: 'dec_bbbbbb', question: 'And this?', at: 2 })] });
    render(<BotDecisions session={chat} />);
    const [first, second] = screen.getAllByTestId('bot-decision').map((row) => within(row));
    expect((first!.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true);
    for (const name of ['Leave it', /Fix it now/]) fireEvent.click(first!.getByRole('checkbox', { name }));
    await act(async () => { fireEvent.click(first!.getByRole('button', { name: 'Send' })); });
    fireEvent.change(second!.getByRole('textbox', { name: 'Other answer' }), { target: { value: ' Next week ' } });
    await act(async () => { fireEvent.click(second!.getByRole('button', { name: 'Send' })); });
    expect(calls('bots:decision')).toEqual([{ id: 'dec_aaaaaa', answer: { chosen: [0, 1] } }, { id: 'dec_bbbbbb', answer: { chosen: [], words: 'Next week' } }]);
    act(() => useBots.setState({ decisions: [asked({ id: 'dec_cccccc' })] }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Dismiss' })); });
    expect(calls('bots:decision').at(-1)).toEqual({ id: 'dec_cccccc' });
  });
});
