/** @vitest-environment jsdom */
/** A bot's own chat reads like a chat: what stays, what folds into the status line and what is hidden, through the rendered transcript. */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta, TranscriptItem } from '../src/shared/types';

const { invoke } = vi.hoisted(() => {
  const invoke = vi.fn(async (channel: string) => channel === 'git:mergePreview' ? { error: 'offline' } : undefined);
  (globalThis as unknown as { window: { harness: unknown } }).window.harness = { platform: 'win32', invoke, on: () => () => undefined };
  return { invoke };
});

import { Header } from '../src/renderer/src/components/Header';
import { Transcript } from '../src/renderer/src/components/Transcript';
import { announcesALook, groupBotChat, plainProblem, rowsAfter } from '../src/renderer/src/components/transcript/bot-chat';
import { chunkDeltaStart } from '../src/renderer/src/components/transcript/grouping';
import { recordTranscriptDelta } from '../src/renderer/src/transcript-delta';
import { useStore } from '../src/renderer/src/store';
import { useBots } from '../src/renderer/src/store/bots';
import { lateNote, type Bot, type BotJob } from '../src/shared/bots';

type Of<K extends TranscriptItem['kind']> = Extract<TranscriptItem, { kind: K }>;
const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 };
const session = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's_chat', title: 'Ada', createdAt: 1, updatedAt: 1, cwd: 'C:/data/bots/ada', status: 'idle', harnessRef: {}, usage,
  config: { harness: 'claude', projectRoot: 'C:/data/bots/ada', permissionMode: 'ask' }, bot: { botId: 'ada', role: 'chat' }, ...over
});

let ids = 0;
const next = (kind: string): string => `${kind}${++ids}`;
const you = (text: string, over: Partial<Of<'user'>> = {}): Of<'user'> => ({ id: next('u'), kind: 'user', ts: 1_700_000_000_000, text, ...over });
const update = (text = 'Updates from Vocs Code. The user did not write this.'): Of<'user'> => you(text, { bot: { name: 'Ada', kind: 'update', title: 'Stop the flicker' } });
const says = (text: string, over: Partial<Of<'assistant'>> = {}): Of<'assistant'> => ({ id: next('a'), kind: 'assistant', ts: 1_700_000_000_000, text, ...over });
const thinks = (over: Partial<Of<'assistant'>> = {}) => says('', { thinking: 'SECRET-REASONING', ...over });
const tool = (name: string, over: Partial<Of<'tool'>> = {}): Of<'tool'> => ({ id: next('t'), kind: 'tool', ts: 1, name, title: `RAW ${name}`, hint: 'other', summary: 'C:/secret/path.ts', output: 'RAW-OUTPUT', status: 'done', durationMs: 1200, ...over });
const read = (over: Partial<Of<'tool'>> = {}) => tool('Read', { hint: 'read', ...over });
const bots = (name: string, over: Partial<Of<'tool'>> = {}) => tool(`mcp__vocs-bots__${name}`, { hint: 'mcp', ...over });
const note = (text: string, over: Partial<Of<'info'>> = {}): Of<'info'> => ({ id: next('i'), kind: 'info', ts: 1, level: 'info', text, ...over });
const over = (status: Of<'turn'>['status'] = 'completed', error?: string): Of<'turn'> => ({ id: next('turn'), kind: 'turn', ts: 1, status, durationMs: 61_000, costUsd: 0.42, usage: { inputTokens: 1200, outputTokens: 60 }, ...(error ? { error } : {}) });
const approval = (kind: Of<'approval'>['request']['kind'], more: Partial<Of<'approval'>> = {}): Of<'approval'> => ({
  id: next('ap'), kind: 'approval', ts: 1, request: {
    id: 'r1', sessionId: 's_chat', harness: 'claude', kind, title: kind === 'question' ? 'Claude has a question' : 'Read outside the folder', createdAt: 1,
    options: [{ id: 'allow', label: 'Allow', kind: 'allow' }, { id: 'deny', label: 'Deny', kind: 'deny' }, { id: 'cancel', label: 'Cancel', kind: 'cancel' }],
    ...(kind === 'question' ? { questions: [{ id: '0', question: 'Blue or green?', options: [{ label: 'Blue' }, { label: 'Green' }] }] } : {})
  }, ...more
});

const put = (items: TranscriptItem[], meta = session()) => useStore.setState({ sessions: [meta], activeId: meta.id, transcripts: { [meta.id]: items }, loaded: { [meta.id]: true }, transcriptStarts: {}, transcriptErrors: {} } as never);
function show(items: TranscriptItem[], meta = session()) {
  put(items, meta);
  return render(<Transcript session={meta} />);
}
/** Every row with something in it, top to bottom, without times. */
function rows(root: ParentNode = document): string[] {
  return [...root.querySelectorAll('.transcript-row')].map((row) => {
    const copy = row.cloneNode(true) as HTMLElement;
    for (const stamp of copy.querySelectorAll('.stamp')) stamp.remove();
    const words = [...copy.querySelectorAll('.md')].map((part) => part.textContent?.trim()).join(' | ') || copy.textContent?.trim() || '';
    return `${row.querySelector('.msg-user') ? 'you' : row.querySelector('.bot-reply') ? 'bot' : row.querySelector('.bot-note')?.getAttribute('data-tone') ?? row.firstElementChild?.firstElementChild?.getAttribute('data-testid') ?? 'row'}: ${words}`;
  });
}
const status = () => screen.queryByTestId('bot-status')?.textContent?.trim();

beforeEach(() => {
  invoke.mockClear();
  useStore.setState({ searchJump: null, showThinking: true, toasts: [], processSummary: null } as never);
  useBots.setState({ bots: [{ id: 'ada', name: 'Ada', color: 'blue' } as Bot], jobs: [], suggestions: [], restore: [], recaps: [], details: false });
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const NOISE = /RAW|SECRET|Turn complete|Worked|steps?\b|1m 1s|\$0|Thinking|Interrupted|Updates from|secret\/path/;

describe('finished turns', () => {
  it('shows only the messages: no steps, reasoning, plans, notices, durations, tokens or cost', () => {
    const { container } = show([
      you('Why is it slow?'), thinks(), read(), tool('Bash', { hint: 'execute' }), tool('Bash', { hint: 'execute' }),
      { id: 'p1', kind: 'plan', ts: 1, entries: [{ content: 'RAW plan', status: 'completed' }] }, note('Claude compacted the conversation context (9 tokens).'),
      says('The cache is off.', { thinking: 'SECRET-REASONING' }), over(), you('Thanks'), says('Any time.'), over()
    ]);
    expect(rows()).toEqual(['you: Why is it slow?', 'bot: The cache is off.', 'you: Thanks', 'bot: Any time.']);
    expect(container.textContent).not.toMatch(NOISE);
    expect(container.querySelectorAll('.tool-card, .work-group, .tool-group, .turn-footer, .thinking, .plan-card')).toHaveLength(0);
    // The time is in the message's own foot, which only shows when it is pointed at.
    expect(container.querySelectorAll('.bot-reply > .msg-foot time')).toHaveLength(2);
    expect(status()).toBeUndefined();
  });

  it('leaves a normal session and a job’s session exactly as they are', () => {
    const items = [you('Fix it', { queuedAs: 'steer' }), thinks(), read(), says('I’ll check the logs.', { thinking: 'x' }), read(), note('Something', { level: 'error' }), says('Done.'), over('interrupted'), update(), bots('nothing_to_report'), over('failed', 'API Error: 529')];
    const html = (meta: SessionMeta) => { const { container } = show(items, meta); const text = container.innerHTML; cleanup(); return text; };
    const normal = html(session({ bot: undefined, status: 'running' }));
    expect(html(session({ bot: { botId: 'ada', role: 'job', jobId: 'job_aaaaaa' }, status: 'running' }))).toBe(normal);
    for (const part of ['work-head', 'turn-footer', 'thinking-toggle', 'Interrupted', 'Failed: API Error: 529', 'I’ll check the logs.', 'Working…', 'steer', 'data-testid="bot-update"']) expect(normal, part).toContain(part);
    expect(normal).not.toMatch(/bot-(?:reply|note|status|chat)/);
    // And with the details on, a bot's chat is that same transcript.
    useBots.setState({ details: true });
    expect(html(session({ status: 'running' }))).toBe(normal);
  });
});

describe('what the bot wrote on the way', () => {
  it('drops marked commentary once the answer is there, and never drops the answer', () => {
    show([you('Hi'), says('Going through your repository now', { phase: 'commentary' }), read(), says('It is fixed.', { phase: 'final' }), over()]);
    expect(rows()).toEqual(['you: Hi', 'bot: It is fixed.']);
  });

  it('without a marker drops only a plain announcement, and keeps everything else in one message', () => {
    show([
      you('What port?'), says('I’ll check the config.'), read(), says('The port is 8080.'), bots('remember'), says('Let me look at the tests, they failed yesterday.'), read(),
      says('Je regarde les tests.'), read(), says('All green now.'), over()
    ]);
    expect(rows()).toEqual(['you: What port?', 'bot: The port is 8080. | Let me look at the tests, they failed yesterday. | Je regarde les tests. | All green now.']);
    expect(screen.getAllByRole('button', { name: 'Copy response' })).toHaveLength(1);
  });

  it('copies the whole message, whatever lay between its parts', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    show([you('x'), says('One.'), read(), says('Two.'), over()]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy response' })); });
    expect(writeText).toHaveBeenCalledWith('One.\n\nTwo.');
  });

  it('keeps a remark when nothing else was said', () => {
    for (const items of [
      [you('Hi'), says('I’ll check the config.'), read(), over()],
      [you('Hi'), says('I’ll check the config.'), over()],
      [you('Hi'), says('Reading along', { phase: 'commentary' }), read(), over('failed', 'x')],
      // The next message's answer is no answer to this one, with or without a turn row between them.
      [you('Hi'), says('I’ll check the config.'), read(), you('And this?'), says('Yes.'), over()]
    ]) {
      show(items);
      expect(rows()[1]).toMatch(/^bot: (?:I’ll check the config\.|Reading along)$/);
      cleanup();
    }
  });

  it('drops an announcement only when a look followed it', () => {
    for (const step of [bots('schedule'), bots('start_job'), bots('follow_up'), tool('Bash', { hint: 'execute' })]) {
      show([you('Go'), says('I’ll check the build.'), step, says('All set.'), over()]);
      expect(rows()).toEqual(['you: Go', 'bot: I’ll check the build. | All set.']);
      cleanup();
    }
    show([you('Go'), says('I’ll check the build.'), tool('ToolSearch'), bots('read_job'), says('It passed.'), over()]);
    expect(rows()).toEqual(['you: Go', 'bot: It passed.']);
  });

  it('knows an announcement only when it can carry nothing else', () => {
    for (const text of ['I’ll check the logs.', "Let me look at the config…", 'Ok, let me read `src/a.ts` first', 'I’m going to search the docs.']) expect(announcesALook(text), text).toBe(true);
    for (const text of [
      'I’ll merge it.', 'Let me know which one you want.', 'I’ll check the logs. The port is 8080.', 'I’ll check it tomorrow.', 'Checking is off by default.', 'I’ll look into it once the release is out.', 'Let me check: it failed.',
      'Let me check the 3 failing tests.', 'Looking good', 'Should I check the logs?', 'The logs say no.', 'I’ll check the logs\n\nDone', 'I’ll check with you first.', '',
      'I’ll check the build every hour.', 'Checking the migration scripts.', 'I’ll open a pull request for the fix and merge it.', 'I’ll look at the logs instead.', 'I’ll only check the tests.', 'I’ll check the build on Mondays.', 'I’ll read the docs and fix it.', 'I’ll review the PR at noon.'
    ]) expect(announcesALook(text), text).toBe(false);
  });
});

describe('while it works', () => {
  const live = session({ status: 'running' });

  it('says one thing at a time in plain words, and nothing raw', () => {
    const cases: [TranscriptItem[], string][] = [
      [[], 'Thinking…'], [[thinks({ streaming: true })], 'Thinking…'], [[read({ status: 'running' })], 'Reading files…'], [[tool('Grep', { hint: 'search', status: 'running' })], 'Looking through files…'],
      [[tool('WebSearch', { hint: 'fetch', status: 'running' })], 'Searching the web…'], [[tool('WebFetch', { hint: 'fetch', status: 'running' })], 'Reading a web page…'], [[bots('start_job', { status: 'running' })], 'Starting a job…'],
      [[bots('request_merge', { status: 'running' })], 'Getting the merge ready…'], [[tool('mcp__x__frobnicate', { hint: 'mcp', status: 'running' })], 'Thinking…'], [[note('Retrying (1/3): 529', { level: 'warn' })], 'Trying again…'],
      [[read({ status: 'running' }), read()], 'Reading files…'], [[read(), read(), read(), says('I’ll check the logs.')], 'Thinking…']
    ];
    for (const [steps, words] of cases) {
      show([you('Go'), ...steps], live);
      expect(status()).toBe(words);
      expect(rows()).toEqual(['you: Go']);
      expect(document.querySelectorAll('.bot-status-line')).toHaveLength(1);
      cleanup();
    }
  });

  it('replaces itself in place, holds a wording for a moment, and is gone with the first words of the reply', () => {
    vi.useFakeTimers();
    const ask = you('Go');
    show([ask], live);
    const slot = document.querySelector('.bot-status');
    act(() => { put([ask, read({ status: 'running' })], live); });
    act(() => { vi.advanceTimersByTime(50); });
    expect(status()).toBe('Reading files…');
    act(() => { put([ask, read(), tool('WebSearch', { hint: 'fetch', status: 'running' })], live); });
    act(() => { vi.advanceTimersByTime(300); });
    expect(status(), 'not yet').toBe('Reading files…');
    act(() => { vi.advanceTimersByTime(900); });
    expect(status()).toBe('Searching the web…');
    act(() => { put([ask, read(), says('Here is what I found so far', { streaming: true })], live); });
    expect(status()).toBeUndefined();
    expect(rows()).toEqual(['you: Go', 'bot: Here is what I found so far']);
    expect(document.querySelector('.bot-status'), 'its place stays').toBe(slot);
  });

  it('says that the chat is being compacted, in a bot’s chat and in a session, whatever else goes on', () => {
    const room = 'Making room: summarising older messages. This can take a few minutes.';
    const line = () => document.querySelector('.bot-status-line, .working')?.textContent?.trim();
    for (const meta of [session(), session({ bot: undefined })]) for (const status of ['idle', 'running'] as const) {
      const at = { ...meta, status };
      // Opened while it is under way.
      const view = show([you('Go'), read({ status: 'running' })], { ...at, compacting: {} });
      expect(line()).toBe(room);
      expect(document.querySelectorAll('.bot-status-line, .working')).toHaveLength(1);
      expect(screen.getByRole('status').textContent).toContain(room);
      view.rerender(<Transcript session={{ ...at, compacting: { waiting: true } }} />);
      expect(screen.getByRole('status').textContent).toContain(`${room} Your message will be sent when this is done.`);
      view.rerender(<Transcript session={at} />);
      if (status === 'idle') expect(line()).toBeUndefined();
      expect(screen.queryByRole('status')?.textContent ?? '').not.toContain(room);
      cleanup();
    }
  });

  it('tells a screen reader once that the bot is working, not every wording', () => {
    const ask = you('Go');
    const view = show([ask], live);
    const spoken = screen.getByRole('status');
    expect(spoken.textContent).toBe('Ada is working');
    expect(spoken.contains(screen.getByTestId('bot-status'))).toBe(false);
    act(() => { put([ask, read({ status: 'running' })], live); });
    expect(screen.getByRole('status')).toBe(spoken);
    expect(spoken.textContent).toBe('Ada is working');
    view.rerender(<Transcript session={session()} />);
    expect(spoken.textContent).toBe('');
  });

  it('holds back a remark while it is still at it, and shows a real text as it comes', () => {
    show([you('Go'), says('I’ll check the logs.'), read({ status: 'running' })], live);
    expect(rows()).toEqual(['you: Go']);
    cleanup();
    show([you('Go'), says('The port is 8080, one moment.'), read({ status: 'running' })], live);
    expect(rows()).toEqual(['you: Go', 'bot: The port is 8080, one moment.']);
    expect(status()).toBe('Reading files…');
  });

  it('never shows words it may have to take back', () => {
    for (const text of ['Now I’ll take a closer l', 'Now I’ll take a closer look at the whole build', 'Now let me read `src/step2.ts', 'Now let me look into the is']) {
      show([you('Go'), says(text, { streaming: true })], live);
      expect(rows()).toEqual(['you: Go']);
      expect(status()).toBe('Thinking…');
      cleanup();
    }
    show([you('Go'), says('I’ll take a closer look, but the port is 80', { streaming: true })], live);
    expect(rows()).toHaveLength(2);
    cleanup();
    // An update may still end with nothing to report, unless what was said leads to a card.
    show([you('Go'), says('On it.'), over(), update(), says('The job is going fine so far, all green.'), read()], live);
    expect(rows()).toEqual(['you: Go', 'bot: On it.']);
    cleanup();
    show([update(), says('May I look at the other folder?'), approval('permission')], session({ status: 'awaiting' }));
    expect(rows()[0]).toBe('bot: May I look at the other folder?');
  });

  it('comes back after a reply only if the turn goes on, and never while it waits for you', () => {
    vi.useFakeTimers();
    const ask = you('Go');
    const words = 'The port is 8080, as the config says.';
    show([ask, says(words, { id: 'a', streaming: true })], live);
    act(() => { vi.advanceTimersByTime(5000); });
    act(() => { put([ask, says(words, { id: 'a' })], live); });
    act(() => { vi.advanceTimersByTime(300); });
    expect(status()).toBeUndefined();
    act(() => { vi.advanceTimersByTime(600); });
    expect(status()).toBe('Thinking…');
    cleanup();
    show([ask, approval('permission')], session({ status: 'awaiting', ongoing: [{ id: 'task:1', kind: 'task', label: 'x', startedAt: 1 }] }));
    expect(status()).toBeUndefined();
  });

  it('says what the bot does and leaves its jobs to the jobs above the composer', () => {
    const job = { id: 'job_aaaaaa', botId: 'ada', title: 'Stop the flicker', brief: 'x', projectRoot: 'C:/work/app', createdAt: 1, updatedAt: 1, sessionIds: ['s_job'], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {} } as BotJob;
    const work = session({ id: 's_job', title: 'Work', status: 'running', bot: { botId: 'ada', role: 'job', jobId: job.id } });
    const open = (items: TranscriptItem[], meta: SessionMeta) => {
      useBots.setState({ jobs: [job] });
      put(items, meta);
      useStore.setState({ sessions: [meta, work] } as never);
      render(<Transcript session={meta} />);
    };
    open([you('Go'), bots('start_job', { status: 'running' })], live);
    expect(status()).toBe('Starting a job…');
    cleanup();
    for (const name of ['start_job', 'add_session', 'message_job', 'request_merge']) {
      open([you('Go'), bots(name)], live);
      expect(status(), name).toBe('Thinking…');
      expect(screen.getByTestId('ongoing-job').textContent).toMatch(/^Stop the flickerWorking/);
      cleanup();
    }
    // The bot's own background work is no strip of its own, but its jobs stay.
    open([you('Go'), says('On it.'), over()], session({ ongoing: [{ id: 'task:1', kind: 'task', label: 'npm run watch', startedAt: 1 }] }));
    expect(status()).toBe('Still busy in the background…');
    expect(screen.queryByTestId('ongoing-autonomous')).toBeNull();
    expect(screen.getAllByTestId('ongoing-job')).toHaveLength(1);
    cleanup();
    open([you('Go'), says('On it.'), over()], session());
    expect(status()).toBeUndefined();
    expect(screen.getAllByTestId('ongoing-job')).toHaveLength(1);
  });

  it('folds the updates from before your message, and leaves the later ones to the jobs list', () => {
    const [first, second] = [you('Go'), you('Thanks')];
    const record = (title: string) => [{ jobId: `job_${title}`, title, text: 'Started', state: 'working' as const }];
    useBots.setState({ recaps: [{ sessionId: 's_chat', before: second.id, rows: record('Earlier') }, { sessionId: 's_chat', rows: record('Later') }] });
    const items = [first, says('On it.'), over(), second, says('Sure.'), over()];
    show(items);
    expect(rows().map((row) => row.split(':')[0])).toEqual(['you', 'bot', 'row', 'you', 'bot']);
    expect(rows()[2]).toContain('Earlier job updates');
    const [earlier, ...more] = screen.getAllByTestId('job-recap');
    expect(more).toEqual([]);
    expect(earlier!.textContent).toContain('Earlier job updates · 1 jobEarlier');
    expect(screen.getByTestId('ongoing-jobs').textContent).toContain('Later');
    expect(screen.getByTestId('ongoing-jobs').textContent).not.toContain('Earlier');
    cleanup();
    // An archived chat has no list of jobs, so it keeps the last updates where they were.
    show(items, session({ archived: true }));
    expect(screen.getAllByTestId('job-recap')).toHaveLength(2);
    expect(screen.queryByTestId('ongoing-jobs')).toBeNull();
  });

  it('counts a reply that gained a part as new', () => {
    const [ask, first, more] = [you('Go'), says('One.'), says('Two.')];
    const items = [ask, first, read(), more];
    expect(rowsAfter(items, groupBotChat(items, true), first.id)).toBe(1);
    expect(rowsAfter(items, groupBotChat(items, true), more.id)).toBe(0);
  });

  it('folds background work into the same line and leaves processes out', () => {
    const task = { id: 'task:1', kind: 'task' as const, label: 'npm run watch', startedAt: 1 };
    useStore.setState({ processSummary: { bySession: { s_chat: [{ pid: 4242, startedAt: 1, name: 'node', label: 'node server.js', detached: true }] } } } as never);
    show([you('Go'), says('Started.'), over()], session({ ongoing: [task] }));
    expect(status()).toBe('Still busy in the background…');
    expect(screen.queryByTestId('ongoing-activity')).toBeNull();
    cleanup();
    show([you('Go'), says('Started.'), over()], session({ ongoing: [{ ...task, detail: 'wakeup' }] }));
    expect(status()).toBeUndefined();
  });
});

describe('turns that end early or quietly', () => {
  it('says Stopped only when a stopped turn left no reply, and never as a warning', () => {
    show([you('Go'), read(), over('interrupted')]);
    expect(rows()).toEqual(['you: Go', 'stopped: Stopped']);
    expect(document.querySelector('[data-tone="stopped"] .icon')).toBeNull();
    cleanup();
    show([you('Go'), says('It is the cache.'), read(), over('interrupted')]);
    expect(rows()).toEqual(['you: Go', 'bot: It is the cache.']);
    cleanup();
    // Steering cuts the turn short; the person has moved on already.
    show([you('Go'), read(), you('No, this one', { queuedAs: 'steer' }), over('interrupted'), says('Right.'), over()]);
    expect(rows()).toEqual(['you: Go', 'you: No, this one', 'bot: Right.']);
    cleanup();
    show([you('Go'), note('Request was aborted.', { level: 'error' }), over('interrupted')]);
    expect(rows()).toEqual(['you: Go', 'stopped: Stopped']);
    cleanup();
    show([you('Go'), over('failed', 'Request was aborted by the user')]);
    expect(rows()).toEqual(['you: Go', 'stopped: Stopped']);
  });

  it('leaves no trace of a silent turn or of what the app told the bot', () => {
    const { container } = show([
      you('Go'), says('On it.'), over(),
      update(), says('The job is still going fine.'), bots('nothing_to_report'), says('Nothing to report.'), over(),
      you('Look again', { routine: { id: 'r', name: 'Follow-up' } }), bots('nothing_to_report'), over(),
      update(), over('interrupted'),
      update('Updates from Vocs Code. Merged.'), read(), says('Merged and cleaned up.'), over()
    ]);
    expect(rows()).toEqual(['you: Go', 'bot: On it.', 'bot: Merged and cleaned up.']);
    expect(container.querySelectorAll('.msg-user')).toHaveLength(1);
    expect(container.textContent).not.toMatch(NOISE);
    expect([...container.querySelectorAll('.transcript-row')].filter((row) => !row.textContent)).toEqual([]);
  });

  it('shows the answer all the same when keeping quiet was refused, or a person wrote in between', () => {
    show([update(), bots('nothing_to_report', { status: 'error' }), says('It is merged.'), over()]);
    expect(rows()).toEqual(['bot: It is merged.']);
    cleanup();
    // The harness never closed the first turn.
    show([update(), bots('nothing_to_report'), you('Which port?'), says('It is 8080.'), over()]);
    expect(rows()).toEqual(['you: Which port?', 'bot: It is 8080.']);
  });
});

describe('what is always there', () => {
  it('keeps pictures and files you sent, and cards for jobs, suggestions and merges', () => {
    useBots.setState({
      jobs: [{ id: 'job_aaaaaa', botId: 'ada', title: 'Stop the flicker', brief: 'x', projectRoot: 'C:/work/app', createdAt: 1, updatedAt: 1, sessionIds: [], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {} } as BotJob],
      suggestions: [{ id: 'sug_1', botId: 'ada', title: 'Cache it', reason: 'Slow', projectRoot: 'C:/work/app', brief: 'x', state: 'open', at: 1 }]
    });
    show([
      you('See', { images: [{ mimeType: 'image/png', data: 'AAAA', name: 'shot.png' }], files: [{ name: 'log.txt', path: 'C:/log.txt' }] as never }),
      says('Starting it.'), bots('start_job'), note('Job: Stop the flicker', { botJob: 'job_aaaaaa' }), says('It is running.'), over(),
      note('Suggestion: Cache it', { botSuggestion: 'sug_1' }),
      update(), bots('request_merge'), note('Merge requested', { mergeRequest: { sessionId: 's_chat', source: 'tool', url: 'https://github.com/o/r/pull/7', head: 'a'.repeat(40), base: 'main', summary: 'Ready.', reason: 'y' } }), bots('nothing_to_report'), over()
    ]);
    expect(screen.getByRole('button', { name: 'Preview shot.png' })).toBeTruthy();
    expect(screen.getByText('log.txt')).toBeTruthy();
    expect(screen.getByTestId('bot-job').textContent).toContain('Stop the flicker');
    expect(screen.getByRole('button', { name: 'Start' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Review PR' })).toBeTruthy();
    // Said around a card, so before and after it.
    expect(rows().map((row) => row.split(':')[0]).slice(0, 4)).toEqual(['you', 'bot', 'bot-job', 'bot']);
  });

  it('keeps an open approval and every question to answer, and a decision in a few words', () => {
    show([you('Go'), approval('permission')], session({ status: 'awaiting' }));
    expect(screen.getByRole('button', { name: 'Allow' })).toBeTruthy();
    expect(status(), 'it waits for you').toBeUndefined();
    cleanup();
    show([you('Go'), approval('question')], session({ status: 'awaiting' }));
    expect(screen.getByRole('button', { name: 'Blue' })).toBeTruthy();
    cleanup();
    show([
      you('Go'), approval('permission', { decision: { optionId: 'allow' } }), approval('command', { decision: { optionId: 'deny' } }), approval('command', { decision: { optionId: 'cancel' } }), approval('command', { decision: { optionId: 'deny', note: 'Interrupted' } }),
      approval('question', { decision: { optionId: 'allow', answers: { 0: 'Green' } } }), says('Green it is.'), over()
    ]);
    expect(rows().slice(1, 3)).toEqual(['decided: You allowed: Read outside the folder', 'decided: You declined: Read outside the folder']);
    expect(document.querySelectorAll('.approval')).toHaveLength(1);
    expect(document.querySelector('.approval')?.textContent).toMatch(/Blue or green\?.*Green/);
  });

  it('keeps what a command answered, a message that never arrived, and a warning about the setup', () => {
    show([
      note('Vocs Code: /help /doctor', { id: 'local-help-s_chat' }), note(lateNote('Ada')), note('MCP server "vocs-bots" is unavailable for this session: x', { level: 'warn' }),
      note('A waiting message was not sent, because the session stopped.', { level: 'warn' }), note('Tool Bash was auto-denied by the harness.', { level: 'warn' }), note('Permission mode set to ask.'),
      you('/context'), note('42% used'), over()
    ]);
    expect(rows().map((row) => row.replace(/^\w+: /, ''))).toEqual([
      'Vocs Code: /help /doctor', lateNote('Ada'), 'MCP server "vocs-bots" is unavailable for this session: x', 'A waiting message was not sent, because the session stopped.', '/context', '42% used'
    ]);
  });
});

describe('errors', () => {
  it('says once, in one plain sentence, why a turn ended', () => {
    // As Claude Code, Pi, a start that failed and a crash write it down.
    const raw = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}';
    for (const [items, sentence] of [
      [[you('Go'), says(raw), over('failed', `success: ${raw}`)], 'The model is overloaded right now. Try again in a moment.'],
      [[you('Go'), read(), note(`Turn failed: ${raw}`, { level: 'error' }), over('failed', raw)], 'The model is overloaded right now. Try again in a moment.'],
      [[you('Go'), note('Failed to start harness: spawn ENOENT C:\\x\\claude.exe', { level: 'error' })], 'Claude Agent SDK couldn’t start. Check its setup in Settings.'],
      [[you('Go'), read(), note('Claude Code process exited with code 1', { level: 'error' }), over('interrupted')], 'Claude Agent SDK stopped unexpectedly. Try again.'],
      [[you('Go'), over('failed')], 'Something went wrong. Try again.'],
      // Nobody stopped these.
      [[you('Go'), over('failed', 'stream aborted by server')], 'This was cut off before it was finished. Try again.'],
      [[you('Go'), note('Turn failed: This operation was aborted', { level: 'error' }), over('failed', 'This operation was aborted')], 'This was cut off before it was finished. Try again.']
    ] as [TranscriptItem[], string][]) {
      show(items);
      expect(rows()).toEqual(['you: Go', `problem: ${sentence}`]);
      cleanup();
    }
  });

  it('B-37: a turn a usage limit refused is no problem, and a run of them is said once', () => {
    const refusal = 'You\'ve hit your 5-hour limit · resets 1:50am (Asia/Singapore)';
    const refused = () => [says(refusal), over('failed', `success: ${refusal}`)];
    show([you('Go'), ...refused(), update(), ...refused(), update(), says('One of two is done.'), ...refused(), you('Hello?'), ...refused(), update(), says('Here I am.'), over()]);
    const paused = 'paused: The usage limit was reached, so this was not finished.';
    expect(rows()).toEqual(['you: Go', paused, 'bot: One of two is done.', paused, 'you: Hello?', paused, 'bot: Here I am.']);
  });

  it('puts an error in plain words, and keeps a sentence that is plain already', () => {
    expect(plainProblem('error_during_execution: Not logged in · Please run /login', 'Pi')).toBe('Pi couldn’t sign in. Check its sign-in or key, then try again.');
    expect(plainProblem('success: You’ve hit your limit · resets 3pm (Asia/Singapore)', 'Pi')).toBe('You’ve hit your limit · resets 3pm (Asia/Singapore).');
    expect(plainProblem('Error: fetch failed', 'Pi')).toBe('Couldn’t reach the model. Check your connection and try again.');
    expect(plainProblem('prompt is too long: 210000 tokens', 'Pi')).toContain('Start fresh under Memory');
    expect(plainProblem('This model needs a paid plan. See https://x.y/z', 'Pi')).toBe('This model needs a paid plan.');
    expect(plainProblem('TypeError: a.b is not a function\n at x (C:\\y.js:1)', 'Pi')).toBe('Something went wrong. Show details has the full error.');
    expect(plainProblem('API Error: 400 input length and `max_tokens` exceed context limit: 199211 + 20000 > 200000', 'Pi')).toContain('Start fresh under Memory');
    expect(plainProblem('API Error: 400 messages.1.content.0.image.source.base64: image exceeds 5 MB maximum', 'Pi')).toBe('A picture in this chat is too large to send. Try a smaller one.');
    expect(plainProblem('API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://x.y/z).', 'Pi')).toBe('The model declined to answer this. Try asking in another way.');
    expect(plainProblem('API Error: 400 max_tokens must be at least 512', 'Pi')).not.toContain('overloaded');
    for (const text of ['Request failed with status code 503', 'Request failed (503)', 'Unexpected server response: 502']) expect(plainProblem(text, 'Pi'), text).toContain('overloaded');
    expect(plainProblem('Claude AI usage limit reached|1760000000', 'Pi')).toBe('The usage limit for this model is reached. Try again later.');
  });

  it('says nothing of trouble beside the work once the bot has answered, or had nothing to say', () => {
    const beside = [note('Auto-compaction failed: 429', { level: 'error' }), note('Extension error (x.ts): boom', { level: 'error' })];
    show([you('Port?'), says('The port is 8080.'), ...beside, over(), update(), bots('nothing_to_report'), ...beside, over()]);
    expect(rows()).toEqual(['you: Port?', 'bot: The port is 8080.']);
    cleanup();
    show([you('Port?'), ...beside, over()]);
    expect(rows()).toEqual(['you: Port?', 'problem: Too many requests right now. Try again in a minute.']);
    cleanup();
    show([you('Port?'), says('Halfway there, the cache is'), note('Turn failed: This operation was aborted', { level: 'error' }), over('failed', 'This operation was aborted')]);
    expect(rows()).toEqual(['you: Port?', 'bot: Halfway there, the cache is', 'problem: This was cut off before it was finished. Try again.']);
  });

  it('keeps an error the bot never got past, drops one it did, and does not repeat a failing update', () => {
    const failing = () => [update(), note('Turn failed: 529 overloaded', { level: 'error' as const }), over('failed', '529 overloaded')];
    show([you('Go'), note('Extension error (x): y', { level: 'error' }), says('Done.'), over(), ...failing(), ...failing(), ...failing()]);
    expect(rows()).toEqual(['you: Go', 'bot: Done.', 'problem: The model is overloaded right now. Try again in a moment.']);
    cleanup();
    show([you('Go'), says('Halfway there.'), note('Turn failed: 529 overloaded', { level: 'error' }), over('failed', '529 overloaded')]);
    expect(rows()).toEqual(['you: Go', 'bot: Halfway there.', 'problem: The model is overloaded right now. Try again in a moment.']);
  });
});

describe('details', () => {
  it('are off by default and one press away in the chat’s own header, only for bots’ chats', () => {
    const items = [you('Go'), read(), says('Done.'), over()];
    show(items);
    expect(document.querySelector('.turn-footer')).toBeNull();
    render(<Header session={session()} />);
    expect(screen.queryByRole('button', { name: /thinking/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
    expect(document.querySelector('.turn-footer')?.textContent).toContain('Turn complete');
    expect(document.querySelector('.work-head')?.textContent).toContain('1 step');
    fireEvent.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(rows()).toEqual(['you: Go', 'bot: Done.']);
    cleanup();
    render(<Header session={session({ bot: undefined })} />);
    expect(screen.getByRole('button', { name: 'Hide thinking' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show details' })).toBeNull();
  });

  it('open by themselves when a search result is in a hidden step, and not for one on screen', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    const step = read();
    const answer = says('Done.');
    show([you('Go'), step, answer, over()]);
    await act(async () => { useStore.setState({ searchJump: { sessionId: 's_chat', itemId: answer.id, n: 1 } }); });
    expect(useBots.getState().details).toBe(false);
    await act(async () => { useStore.setState({ searchJump: { sessionId: 's_chat', itemId: step.id, n: 2 } }); });
    expect(useBots.getState().details).toBe(true);
    expect(document.querySelector(`[data-item-id="${step.id}"]`)?.classList.contains('search-jump-hl')).toBe(true);
  });
});

describe('long chats', () => {
  it('does not read finished turns again while a reply streams, and keeps the offsets of their rows', () => {
    let reads = 0;
    const history: TranscriptItem[] = [];
    for (let i = 0; i < 1500; i++) {
      history.push(you(`q${i}`), read(), { id: next('a'), kind: 'assistant', ts: 1, get text() { reads++; return `closed answer ${i}`; } }, over());
    }
    const ask = you('Go');
    let items: TranscriptItem[] = [...history, ask];
    let chunks = groupBotChat(items, true);
    expect(chunks).toHaveLength(3001);
    reads = 0;
    for (let i = 0; i < 30; i++) {
      const before = items;
      items = [...history, ask, says(`a real answer that keeps growing ${i}`, { id: 'live', streaming: true })];
      recordTranscriptDelta(items, before, history.length + 1);
      const grown = groupBotChat(items, true);
      expect(chunkDeltaStart(grown, chunks)).toBe(3000);
      chunks = grown;
    }
    expect(reads).toBe(0);
    expect(chunks).toHaveLength(3002);
    expect(chunks, 'the same as from scratch').toEqual(groupBotChat([...items], true));
  });

  it('mounts only the rows near the view', () => {
    const { container } = show(Array.from({ length: 400 }, (_, i) => [you(`q${i}`), read(), says(`answer ${i}`), over()]).flat());
    expect(container.querySelectorAll('.transcript-row').length).toBeLessThan(80);
  });
});
