/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { App } from '../src/renderer/src/App';
import { useStore } from '../src/renderer/src/store';
import type { BotCatalog, BotBoundJob, BotJobDraft, BotProfile, BotSnapshot } from '../src/shared/bots';
import type { AppSettings, SessionMeta } from '../src/shared/types';

const invoke = vi.fn();
const bridge = { platform: 'win32', invoke, on: vi.fn((_channel: string, _listener: (payload: unknown) => void) => () => undefined) };

beforeEach(() => {
  Object.defineProperty(window, 'harness', { configurable: true, value: bridge });
  invoke.mockReset().mockResolvedValue(undefined);
  bridge.on.mockReset().mockImplementation(() => () => undefined);
  useStore.setState({ ...useStore.getInitialState(), booted: true, boot: vi.fn(), sidebarOpen: true, view: 'settings', settings: {
    folders: [], folderStyles: {}, providers: [], binaries: {}, onboardingDone: true, agent: { enabled: true, collapsed: true }
  } as unknown as AppSettings });
});
afterEach(cleanup);

const ok = <T,>(value: T) => ({ ok: true, value });
const catalog: BotCatalog = { hosts: [{ id: 'local', kind: 'local' }], skills: [], templates: [], capabilities: { execution: 'blocked', runners: [] } };
const saved: BotProfile = { id: 'bot', ownerId: 'owner', revisions: [], current: {
  name: 'Review Bot', instructions: 'Review carefully', skills: [], harness: 'pi', model: 'saved/model', hostOverrideId: 'offline',
  version: 1, createdAt: 0, archived: false
}, preferences: { text: null, updatedAt: 0, version: 0 } };

function fixture(profiles: BotProfile[] = []) {
  const snapshot: BotSnapshot = { schemaVersion: 1, owner: { id: 'owner', defaultHostId: 'local' }, host: catalog.hosts[0], capabilities: catalog.capabilities,
    profiles, jobs: [], receipts: [], conversations: [], audit: [] };
  invoke.mockImplementation(async (channel) => {
    if (channel === 'bots:status') return { enabled: true };
    if (channel === 'bots:snapshot') return ok(snapshot);
    if (channel === 'bots:catalog') return ok(catalog);
    if (channel === 'git:folderBranch') return {};
    return undefined;
  });
  return snapshot;
}

async function openBots() {
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Vocs Bots' }));
}

it('offers a blank profile or Review Bot template without running anything', async () => {
  const snapshot = fixture();
  const read = invoke.getMockImplementation()!;
  const pin = { name: 'review-notes', revision: 'a'.repeat(64) };
  const template = { name: 'Review Bot', instructions: 'Review carefully', skills: [], harness: null, model: null, hostOverrideId: null };
  invoke.mockImplementation(async (channel, request) => {
    if (channel === 'bots:catalog') return ok({ ...catalog, skills: [{ ...pin, description: 'Reviewed fixture' }] });
    if (channel === 'bots:template') return ok({ id: 'review', profile: template });
    if (channel === 'bots:create') {
      const created = { ...saved, current: { ...saved.current, ...request } };
      snapshot.profiles = [created];
      return ok(created);
    }
    return read(channel);
  });
  await openBots();
  expect(await screen.findByRole('button', { name: 'Create bot' })).toBeTruthy();
  fireEvent.click(button('Use Review Bot template'));
  const form = await screen.findByRole('region', { name: 'New bot profile' });
  expect((within(form).getByLabelText('Bot name') as HTMLInputElement).value).toBe('Review Bot');
  fireEvent.click(within(form).getByRole('checkbox', { name: /review-notes/ }));
  fireEvent.click(button('Save bot'));
  await screen.findByRole('tab', { name: 'Conversation', selected: true });
  expect(invoke).toHaveBeenCalledWith('bots:template', { id: 'review' });
  expect(invoke).toHaveBeenCalledWith('bots:create', { ...template, skills: [pin] });
  expect(invoke.mock.calls.filter(([channel]) => channel === 'bots:start' || channel === 'bots:chat')).toEqual([]);
});

it('opts in from desktop Settings without changing Vox Bot or generic settings', async () => {
  invoke.mockImplementation(async (channel) => {
    if (channel === 'bots:status') return { enabled: false };
    if (channel === 'bots:setPreview') return { ok: true, value: { enabled: true } };
    return undefined;
  });
  render(<App />);
  const toggle = await screen.findByRole('checkbox', { name: 'Vocs Bots preview', checked: false });
  await waitFor(() => expect((toggle as HTMLButtonElement).disabled).toBe(false));
  expect(screen.queryByRole('button', { name: 'Vocs Bots' })).toBeNull();
  fireEvent.click(toggle);
  const entry = await screen.findByRole('button', { name: 'Vocs Bots' });
  expect(invoke).toHaveBeenCalledWith('bots:setPreview', { enabled: true });
  expect(invoke).not.toHaveBeenCalledWith('settings:update', expect.anything());
  expect(screen.getByRole('button', { name: 'Open Vox Bot' })).toBeTruthy();
  fireEvent.click(entry);
  expect(useStore.getState().view).toBe('bots');
});

it.each(['browser', 'remote'])('does not expose or invoke Bots on %s transport', async (transport) => {
  Object.defineProperty(window, 'harness', { configurable: true, value: transport === 'browser'
    ? { ...bridge, platform: transport } : { ...bridge, can: () => false } });
  fixture([saved]);
  await act(async () => { render(<App />); });
  expect(screen.queryByRole('checkbox', { name: 'Vocs Bots preview' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Vocs Bots' })).toBeNull();
  expect(invoke.mock.calls.filter(([channel]) => channel.startsWith('bots:'))).toEqual([]);
});

function change(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
const button = (name: string) => screen.getByRole('button', { name });
const fault = (code: string, message: string) => ({ ok: false, error: { code, message } });
async function detail() {
  await openBots();
  fireEvent.click(await screen.findByRole('button', { name: saved.current.name }));
}

it('labels the local host and preserves the source in host choices and summaries', async () => {
  const snapshot = fixture([{ ...saved, current: { ...saved.current, hostOverrideId: null } }]);
  snapshot.jobs = [{ id: 'local-job', botId: 'bot', botVersion: 1, ownerId: 'owner', brief: 'Local fixture', projectId: 'fixture-project',
    binding: { hostId: 'local', harness: 'pi', model: 'fixture', billingRoute: 'unknown', policyVersion: 1, runner: 'scripted' },
    grants: [], grantsVersion: 0, createdAt: 1, updatedAt: 1, workspaceRef: null, sessionId: 'local-session', state: 'queued', checkRequired: false } satisfies BotBoundJob];
  await detail();
  expect(screen.getAllByText('This computer · Owner default', { selector: 'dd' })).toHaveLength(2);
  const jobHost = within(screen.getByLabelText('Job host'));
  expect(jobHost.getByRole('option', { name: 'This computer · Owner default', selected: true })).toBeTruthy();
  expect(jobHost.getByRole('option', { name: 'This computer · Job override' })).toBeTruthy();
  change('Job host', 'local');
  expect(screen.getByText('This computer · Job override', { selector: 'dd' })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
  const defaultHost = within(screen.getByLabelText('Default host'));
  expect(defaultHost.getByRole('option', { name: 'This computer · Owner default', selected: true })).toBeTruthy();
  expect(defaultHost.getByRole('option', { name: 'This computer · Bot override' })).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: 'Jobs' }));
  expect(screen.getByText('This computer', { exact: true })).toBeTruthy();
});

it('retains an unavailable profile and rebases a failed edit only by explicit choice', async () => {
  const snapshot = fixture([saved]);
  const read = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (channel, request) => {
    if (channel === 'bots:edit') {
      snapshot.profiles = [{ ...saved, current: { ...saved.current, version: 2, name: 'Other window' } }];
      if (request.expectedVersion === 1) return fault('version_conflict', 'Version conflict.');
      const next = { ...saved, current: { ...saved.current, ...request.profile, version: 3 } };
      snapshot.profiles = [next];
      return ok(next);
    }
    if (channel === 'bots:archive') {
      const current = snapshot.profiles[0];
      const next = { ...current, current: { ...current.current, archived: true, version: 4 } };
      snapshot.profiles = [next];
      return ok(next);
    }
    return read(channel);
  });
  await detail();
  const first = screen.getByRole('tab', { name: 'Conversation', selected: true });
  fireEvent.keyDown(first, { key: 'End' });
  expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Settings', selected: true }));
  expect(screen.getByRole('option', { name: 'saved/model (unavailable)' })).toBeTruthy();
  expect(screen.getByRole('option', { name: 'Unavailable host · Bot override' }).getAttribute('value')).toBe('offline');
  change('Bot name', 'My edit');
  fireEvent.click(button('Save bot'));
  fireEvent.click(await screen.findByRole('button', { name: 'Keep draft on latest revision' }));
  expect((screen.getByLabelText('Bot name') as HTMLInputElement).value).toBe('My edit');
  fireEvent.click(button('Save bot'));
  await screen.findByRole('heading', { name: 'My edit' });
  expect(invoke.mock.calls.filter(([channel]) => channel === 'bots:edit')).toEqual([1, 2].map((expectedVersion) => ['bots:edit', {
    botId: 'bot', expectedVersion, profile: { name: 'My edit', instructions: 'Review carefully', skills: [], harness: 'pi', model: 'saved/model', hostOverrideId: 'offline' }
  }]));
  fireEvent.click(button('Archive bot'));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Archive bot' }));
  await screen.findByText('Archived · New work is disabled. History is retained.');
  expect(invoke).toHaveBeenCalledWith('bots:archive', { botId: 'bot', expectedVersion: 3 });
});

it('lists only this bot’s active jobs in the archive confirmation', async () => {
  const snapshot = fixture([saved]);
  const jobs = [
    ['queued', 'Waiting for a runner', 'Queued'], ['starting', 'Preparing workspace', 'Starting'],
    ['running', 'Reviewing changes', 'Running'], ['awaiting_owner', 'Waiting for approval', 'Awaiting owner']
  ] as const;
  const binding = { hostId: 'local', harness: 'pi', model: 'fixture', billingRoute: 'unknown', policyVersion: 1, runner: 'scripted' } as const;
  snapshot.jobs = jobs.map(([state, brief]) => ({ id: `job-${state}`, botId: 'bot', botVersion: 1, ownerId: 'owner', brief, projectId: 'fixture-project',
    binding, grants: [], grantsVersion: 0, createdAt: 1, updatedAt: 1, workspaceRef: null, sessionId: `session-${state}`, state, checkRequired: false }));
  const sample = snapshot.jobs[0] as BotBoundJob;
  snapshot.jobs.push({ ...sample, id: 'finished', state: 'completed', brief: 'Finished yesterday' },
    { ...sample, id: 'other-job', botId: 'other-bot', brief: 'Another bot’s work' });
  await detail();
  fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
  fireEvent.click(button('Archive bot'));
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText(/does not stop/i)).toBeTruthy();
  const items = dialog.getAllByRole('listitem');
  expect(items).toHaveLength(4);
  for (const [state, brief, label] of jobs) {
    expect(items.some((item) => [brief, label, `job-${state}`].every((part) => item.textContent?.includes(part)))).toBe(true);
  }
  expect(invoke).not.toHaveBeenCalledWith('bots:archive', expect.anything());
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
});

it('saves only explicit bot preferences and forgets the exact saved version after confirmation', async () => {
  const snapshot = fixture([saved]);
  const read = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (channel, request) => {
    if (channel === 'bots:memoryEdit' || channel === 'bots:forget') {
      const preferences = { version: request.expectedVersion + 1, text: request.text ?? null, updatedAt: 1 };
      snapshot.profiles = [{ ...saved, preferences }];
      return ok(preferences);
    }
    return read(channel);
  });
  await detail();
  change('Message', 'Not a preference');
  fireEvent.click(screen.getByRole('tab', { name: 'Memory' }));
  change('Preference text', 'Keep it\nshort.');
  fireEvent.click(button('Save preferences'));
  expect((await screen.findByLabelText('Stored preference text')).textContent).toBe('Keep it\nshort.');
  fireEvent.click(button('Forget preferences'));
  const confirm = within(await screen.findByRole('dialog')).getByRole('button', { name: 'Forget preferences' });
  expect(invoke).not.toHaveBeenCalledWith('bots:forget', expect.anything());
  fireEvent.click(confirm);
  await screen.findByText('Nothing stored.');
  expect(invoke).toHaveBeenCalledWith('bots:memoryEdit', { botId: 'bot', expectedVersion: 0, text: 'Keep it\nshort.' });
  expect(invoke).toHaveBeenCalledWith('bots:forget', { botId: 'bot', expectedVersion: 1 });
  expect(invoke.mock.calls.filter(([channel]) => /^(intelligence|knowledge):/.test(channel))).toEqual([]);
});

const selection = { hostId: 'offline', hostSource: 'bot', harness: 'pi', model: 'saved/model', billingRoute: 'unknown' } as const;
const blocked = (draft: BotJobDraft) => ({ status: 'blocked', draft, selection, reasons: ['runner_unqualified'] });

it('keeps blocked chat and job drafts and retries an unchanged Start with the same action ID', async () => {
  fixture([saved]);
  const read = invoke.getMockImplementation()!;
  let starts = 0;
  invoke.mockImplementation(async (channel, request) => {
    if (channel === 'bots:chat') return ok({ status: 'blocked', text: request.text, selection, reasons: ['host_unavailable'] });
    if (channel === 'bots:preflight') return ok(blocked(request));
    if (channel === 'bots:start') {
      starts++;
      return starts === 1 ? fault('write_failed', 'Could not write receipt.') : ok({ status: 'blocked', preflight: blocked(request.draft), receipt: { sessionId: null } });
    }
    return read(channel);
  });
  await detail();
  change('Message', 'Think only');
  fireEvent.click(button('Send message'));
  await screen.findByText('The selected host is unavailable. No other host was selected.');
  change('Job brief', 'Review it');
  change('Project ID', 'fixture-project');
  fireEvent.click(button('Add grant'));
  change('Grant 1 project ID', 'fixture-shared');
  fireEvent.click(button('Start job'));
  await screen.findByText('Could not write receipt.');
  fireEvent.click(button('Back to bots'));
  fireEvent.click(button(saved.current.name));
  expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('Think only');
  expect((screen.getByLabelText('Job brief') as HTMLTextAreaElement).value).toBe('Review it');
  fireEvent.click(button('Start job'));
  await screen.findByText('Blocked receipt recorded. No associated session.');
  expect(screen.queryByRole('button', { name: 'Open associated session' })).toBeNull();
  change('Job brief', 'Review another thing');
  fireEvent.click(button('Start job'));
  await screen.findByText('Blocked receipt recorded. No associated session.');
  const requests = invoke.mock.calls.filter(([channel]) => channel === 'bots:start').map(([, request]) => request);
  expect(requests).toHaveLength(3);
  expect(requests[1]).toEqual(requests[0]);
  expect(requests[2].actionId).not.toBe(requests[1].actionId);
  expect(requests[0].draft.grants).toEqual([{ projectId: 'fixture-shared', access: 'read' }]);
  expect(useStore.getState().view).toBe('bots');
  expect(invoke.mock.calls.filter(([channel]) => channel === 'sessions:create')).toEqual([]);
});

it('uses a compact secondary button for adding a grant', async () => {
  fixture([saved]);
  await detail();
  const grant = button('Add grant');
  expect(grant.classList.contains('btn-default')).toBe(true);
  expect(grant.classList.contains('btn-sm')).toBe(true);
  expect(grant.parentElement?.classList.contains('bots-actions')).toBe(true);
  fireEvent.click(grant);
  expect(screen.getByLabelText('Grant 1 project ID')).toBeTruthy();
});

it('requires explicit button activation to start a job or save a profile', async () => {
  fixture([saved]);
  const read = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (channel, request) => {
    if (channel === 'bots:preflight') return ok(blocked(request));
    if (channel === 'bots:start') return ok({ status: 'blocked', preflight: blocked(request.draft) });
    if (channel === 'bots:edit') return ok(saved);
    return read(channel);
  });
  const submitFrom = (name: string) => {
    const input = screen.getByLabelText(name) as HTMLInputElement;
    fireEvent(input.form!, new SubmitEvent('submit', { submitter: input, bubbles: true, cancelable: true }));
  };
  await detail();
  change('Job brief', 'Do not start from a field');
  change('Project ID', 'project-fixture');
  fireEvent.click(button('Add grant'));
  change('Grant 1 project ID', 'grant-fixture');
  await act(async () => { submitFrom('Project ID'); submitFrom('Grant 1 project ID'); });
  expect(invoke.mock.calls.filter(([channel]) => channel === 'bots:preflight' || channel === 'bots:start')).toEqual([]);
  await act(async () => { fireEvent.click(button('Start job')); });
  expect(invoke).toHaveBeenCalledWith('bots:start', expect.objectContaining({ actionId: expect.any(String) }));
  fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
  change('Bot name', 'New name');
  await act(async () => { submitFrom('Bot name'); });
  expect(invoke).not.toHaveBeenCalledWith('bots:edit', expect.anything());
  await act(async () => { fireEvent.click(button('Save bot')); });
  expect(invoke).toHaveBeenCalledWith('bots:edit', expect.anything());
});

it('keeps drafts, the Start ID, and successful results across failed refreshes', async () => {
  fixture([saved]);
  const read = invoke.getMockImplementation()!;
  let catalogFails = false;
  let attempts = 0;
  invoke.mockImplementation(async (channel, request) => {
    if (channel === 'bots:catalog' && catalogFails) return fault('skill_unavailable', 'Skills unavailable.');
    if (channel === 'bots:preflight') return ok(blocked(request));
    if (channel === 'bots:start') return ++attempts === 1 ? fault('write_failed', 'Could not write receipt.')
      : ok({ status: 'blocked', preflight: blocked(request.draft), receipt: { sessionId: null } });
    if (channel === 'bots:edit') return fault('version_conflict', 'Version conflict.');
    return read(channel);
  });
  const tab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }));
  const value = (name: string) => (screen.getByLabelText(name) as HTMLInputElement).value;
  await detail();
  change('Message', 'Unsent message');
  change('Job brief', 'Unsent brief');
  change('Project ID', 'fixture-project');
  fireEvent.click(button('Start job'));
  await screen.findByText('Could not write receipt.');
  tab('Memory');
  change('Preference text', 'Unsaved memory');
  tab('Settings');
  change('Bot name', 'Unsaved name');
  catalogFails = true;
  fireEvent.click(button('Refresh'));
  await screen.findByText(/Skills unavailable/);
  expect(value('Bot name')).toBe('Unsaved name');
  fireEvent.click(button('Save bot'));
  await screen.findByText(/Version conflict.*Your draft is unchanged/);
  expect(value('Bot name')).toBe('Unsaved name');
  tab('Memory');
  expect(value('Preference text')).toBe('Unsaved memory');
  tab('Conversation');
  expect(value('Message')).toBe('Unsent message');
  expect(value('Job brief')).toBe('Unsent brief');
  expect(value('Project ID')).toBe('fixture-project');
  fireEvent.click(button('Start job'));
  await screen.findByText('Blocked receipt recorded. No associated session.');
  expect(screen.getByText(/Skills unavailable/)).toBeTruthy();
  const starts = invoke.mock.calls.filter(([channel]) => channel === 'bots:start');
  expect(starts).toHaveLength(2);
  expect(starts[1]).toEqual(starts[0]);
  catalogFails = false;
  fireEvent.click(button('Retry refresh'));
  await waitFor(() => expect(screen.queryByText(/Skills unavailable/)).toBeNull());
  expect(value('Message')).toBe('Unsent message');
});

it('labels scripted results and opens managed history via bots:history and push events without generic controls', async () => {
  const snapshot = fixture([saved]);
  const read = invoke.getMockImplementation()!;
  const binding = { hostId: 'local', harness: 'pi', model: 'fixture', billingRoute: 'unknown', policyVersion: 1, runner: 'scripted' } as const;
  const job: BotBoundJob = { id: 'fixture-job', botId: 'bot', botVersion: 1, ownerId: 'owner', brief: 'Review it', projectId: 'fixture-project',
    binding, grants: [{ id: 'g1', ownerId: 'owner', jobId: 'fixture-job', projectId: 'extra', access: 'read', issuedBy: 'owner', workspaceRef: 'extra', issuedAt: 1, revokedAt: null }],
    grantsVersion: 1, createdAt: 1, updatedAt: 1, workspaceRef: null, sessionId: 'managed_job-1', state: 'running', checkRequired: false };
  const receipt = { ownerId: 'owner', botId: 'bot', actionId: 'action', requestDigest: 'digest', jobId: job.id, sessionId: job.sessionId, createdAt: 1 };
  const listeners = new Map<string, Set<(payload: unknown) => void>>();
  bridge.on.mockImplementation((channel: string, listener: (payload: unknown) => void) => {
    const set = listeners.get(channel) ?? new Set();
    set.add(listener);
    listeners.set(channel, set);
    return () => { set.delete(listener); };
  });
  const loadTranscript = vi.fn(async () => undefined);
  useStore.setState({ loadTranscript });
  const historyGate = Promise.withResolvers<unknown>();
  invoke.mockImplementation(async (channel, request) => {
    if (channel === 'bots:chat') return ok({ status: 'accepted', state: 'running', conversation: { id: 'c1', botId: 'bot', botVersion: 1, ownerId: 'owner', sessionId: 'managed_chat-1', mode: 'chat-safe', binding } });
    if (channel === 'bots:preflight') return ok({ status: 'ready', draft: request, runner: 'scripted', selection });
    if (channel === 'bots:start') {
      snapshot.jobs = [job]; snapshot.receipts = [receipt];
      return ok({ status: 'accepted', job, receipt });
    }
    if (channel === 'bots:history') return historyGate.promise;
    if (channel === 'bots:revokeGrant') {
      snapshot.jobs = [{ ...job, grantsVersion: 2, grants: [{ ...job.grants[0], revokedAt: 10 }], state: 'cancelled' }];
      return ok(snapshot.jobs[0]);
    }
    return read(channel);
  });
  await detail();
  change('Message', 'Scripted discussion');
  fireEvent.click(button('Send message'));
  await screen.findByText('Scripted test output ·');
  change('Job brief', 'Review it');
  change('Project ID', 'fixture-project');
  fireEvent.click(button('Start job'));
  const sessionView = await screen.findByRole('region', { name: 'Managed bot session' });
  expect(invoke).toHaveBeenCalledWith('bots:history', { sessionId: 'managed_job-1' });
  expect(loadTranscript).not.toHaveBeenCalled();
  // Push events arriving before bots:history resolves must be buffered and filtered against history.seq.
  act(() => {
    for (const emit of listeners.get('push:botsSessionEvent') ?? []) {
      emit({ runner: 'scripted', envelope: { sessionId: 'managed_job-1', seq: 2, event: { type: 'item.upsert', item: { kind: 'info', id: 'stale', ts: 2, level: 'info', text: 'Ignored stale seq' } } } });
      emit({ runner: 'scripted', envelope: { sessionId: 'managed_job-1', seq: 3, event: { type: 'item.upsert', item: { kind: 'info', id: 'buffered', ts: 3, level: 'info', text: '[Scripted] Buffered update' } } } });
    }
  });
  await act(async () => {
    historyGate.resolve(ok({
      session: { id: 'managed_job-1', title: 'Review it', cwd: '', status: 'running', harnessRef: {},
        config: { harness: 'pi', projectRoot: '', permissionMode: 'ask' },
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }, createdAt: 1, updatedAt: 1 },
      runner: 'scripted',
      seq: 2,
      items: [{ kind: 'info', id: 'item-1', ts: 1, level: 'info', text: '[Scripted] Initial history' }]
    }));
  });
  expect(within(sessionView).getByText('Vocs Bots')).toBeTruthy();
  expect(within(sessionView).getByText('Scripted')).toBeTruthy();
  expect(within(sessionView).getByText(/Project: fixture-project/)).toBeTruthy();
  expect(await within(sessionView).findByText('[Scripted] Initial history')).toBeTruthy();
  expect(within(sessionView).queryByText('Ignored stale seq')).toBeNull();
  expect(within(sessionView).getByText('[Scripted] Buffered update')).toBeTruthy();
  expect(within(sessionView).queryByRole('textbox')).toBeNull();
  act(() => {
    for (const emit of listeners.get('push:botsSessionEvent') ?? []) {
      emit({ runner: 'scripted', envelope: { sessionId: 'managed_job-1', seq: 4, event: { type: 'item.upsert', item: { kind: 'info', id: 'live', ts: 4, level: 'info', text: '[Scripted] Live update' } } } });
    }
  });
  expect(within(sessionView).getByText('[Scripted] Live update')).toBeTruthy();
  fireEvent.click(within(sessionView).getByRole('button', { name: 'Revoke grant' }));
  const confirmDialog = await screen.findByRole('dialog');
  fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Revoke grant' }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith('bots:revokeGrant', { sessionId: 'managed_job-1', grantId: 'g1', expectedVersion: 1 }));
  fireEvent.click(within(sessionView).getByRole('button', { name: 'Back to Review Bot' }));
  expect(screen.getByRole('tab', { name: 'Conversation', selected: true })).toBeTruthy();
  expect((screen.getByLabelText('Job brief') as HTMLTextAreaElement).value).toBe('Review it');
  fireEvent.click(screen.getByRole('tab', { name: 'Jobs' }));
  expect(screen.getByText('Cancelled')).toBeTruthy();
  expect(screen.getByText('A session is associated; the receipt does not confirm execution.')).toBeTruthy();
  expect(within(screen.getByRole('tabpanel', { name: 'Jobs' })).getByText('Scripted test output ·')).toBeTruthy();
});

it('handles Stop, Clear check, and follow_up_failed honestly without hiding saved state', async () => {
  const snapshot = fixture([saved]);
  const read = invoke.getMockImplementation()!;
  const binding = { hostId: 'local', harness: 'pi', model: 'fixture', billingRoute: 'unknown', policyVersion: 1, runner: 'scripted' } as const;
  const runningJob: BotBoundJob = { id: 'j1', botId: 'bot', botVersion: 1, ownerId: 'owner', brief: 'Active job', projectId: 'p1',
    binding, grants: [], grantsVersion: 0, createdAt: 1, updatedAt: 1, workspaceRef: null, sessionId: 'managed_j1', state: 'running', checkRequired: false };
  snapshot.jobs = [runningJob];
  invoke.mockImplementation(async (channel) => {
    if (channel === 'bots:stop') {
      snapshot.jobs = [{ ...runningJob, state: 'interrupted', checkRequired: true }];
      return ok({ status: 'interrupted' });
    }
    if (channel === 'bots:clearCheck') {
      snapshot.jobs = [{ ...runningJob, state: 'interrupted', checkRequired: false }];
      return fault('follow_up_failed', 'Owner check saved, next queued dispatch failed.');
    }
    if (channel === 'bots:history') return fault('not_found', 'Session not materialized');
    return read(channel);
  });
  await detail();
  fireEvent.click(screen.getByRole('tab', { name: 'Jobs' }));
  const jobsPanel = screen.getByRole('tabpanel', { name: 'Jobs' });
  fireEvent.click(within(jobsPanel).getByRole('button', { name: 'Open associated session' }));
  const sessionView = await screen.findByRole('region', { name: 'Managed bot session' });
  expect(await within(sessionView).findByText(/No materialized session transcript yet/)).toBeTruthy();
  fireEvent.click(within(sessionView).getByRole('button', { name: 'Stop' }));
  expect(await within(sessionView).findByText(/Stop was not confirmed/)).toBeTruthy();
  fireEvent.click(await within(sessionView).findByRole('button', { name: 'Clear check' }));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toMatch(/Change saved, but a follow-up step failed/);
  await waitFor(() => expect(within(sessionView).queryByRole('button', { name: 'Clear check' })).toBeNull());
});

it.each([
  ['store_unavailable', /bot store is unavailable/i, /check access to the bot store/i],
  ['unsupported_schema', /bot store version is not supported/i, /use a compatible version/i]
])('explains %s after the preview fails closed', async (code, reason, nextStep) => {
  fixture([saved]);
  const read = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (channel) => channel === 'bots:edit' ? fault(code, 'Fixture store failure.') : read(channel));
  await detail();
  fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
  change('Bot name', 'Cannot save');
  fireEvent.click(button('Save bot'));
  await waitFor(() => expect(useStore.getState().view).toBe('chat'));
  expect(screen.queryByRole('button', { name: 'Vocs Bots' })).toBeNull();
  const notice = screen.getByText(reason);
  expect(notice.textContent).toMatch(/Vocs Bots preview is off/);
  expect(notice.textContent).toMatch(nextStep);
});

it('backs through sessions A and X after opting out from Settings', async () => {
  fixture();
  const read = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (channel) => channel === 'bots:setPreview' ? ok({ enabled: false }) : read(channel));
  const sessions: SessionMeta[] = ['X', 'A'].map((id) => ({ id, title: id, cwd: 'G:/fixture', status: 'idle', harnessRef: {},
    config: { harness: 'native', projectRoot: 'G:/fixture', permissionMode: 'ask' },
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }, createdAt: 1, updatedAt: 1
  }));
  useStore.setState({ sessions, loadTranscript: vi.fn(async () => undefined) });
  await useStore.getState().setActive('X');
  await useStore.getState().setActive('A');
  await openBots();
  await screen.findByRole('button', { name: 'Create bot' });
  fireEvent.click(button('Back to workspace'));
  expect(useStore.getState()).toMatchObject({ view: 'chat', activeId: 'A' });
  fireEvent.click(button('Settings'));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Vocs Bots preview', checked: true }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Vocs Bots' })).toBeNull());
  const back = () => act(async () => { await useStore.getState().navBack(); });
  await back();
  expect(useStore.getState()).toMatchObject({ view: 'chat', activeId: 'A' });
  await back();
  expect(useStore.getState()).toMatchObject({ view: 'chat', activeId: 'X' });
  expect(useStore.getState().history).toEqual([
    { view: 'chat', sessionId: 'X' }, { view: 'chat', sessionId: 'A' }, { view: 'settings', sessionId: 'A' }
  ]);
});

it('clears cached views on opt-out and ignores a late snapshot after re-enabling', async () => {
  fixture([saved]);
  const read = invoke.getMockImplementation()!;
  let enabled = true;
  let delay = false;
  let finish!: (value: unknown) => void;
  const late = new Promise((resolve) => { finish = resolve; });
  invoke.mockImplementation(async (channel, request) => {
    if (channel === 'bots:setPreview') { enabled = request.enabled; return ok({ enabled }); }
    if (channel === 'bots:snapshot' && delay) return late;
    return read(channel);
  });
  await detail();
  change('Message', 'Do not cache this across opt-out');
  delay = true;
  fireEvent.click(button('Refresh'));
  fireEvent.click(button('Settings'));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Vocs Bots preview', checked: true }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Vocs Bots' })).toBeNull());
  delay = false;
  fireEvent.click(screen.getByRole('checkbox', { name: 'Vocs Bots preview', checked: false }));
  fireEvent.click(await screen.findByRole('button', { name: 'Vocs Bots' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Review Bot' }));
  const firstSnapshot = await read('bots:snapshot');
  await act(async () => { finish(ok({ ...firstSnapshot.value, profiles: [] })); });
  expect((screen.getByLabelText('Message') as HTMLTextAreaElement).value).toBe('');
  expect(screen.getByRole('heading', { name: 'Review Bot' })).toBeTruthy();
});
