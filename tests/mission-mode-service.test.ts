/**
 * MissionService against the real SessionManager and SessionStore, scripted adapters and a temp git
 * repository: turning a session into a Lead, Builders and their limit, host messages that wait for
 * an idle boundary and arrive combined, the failed-check block, approvals routed to the Lead or kept
 * with the user, restart without dispatch and the one Resume message, and record writes that fail.
 */
import { execFile } from 'node:child_process';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { SessionManager } from '../src/main/session-manager';
import { SessionStore } from '../src/main/store';
import { defaultSettings, type SettingsStore } from '../src/main/settings';
import type { AnalyticsStore } from '../src/main/analytics';
import type { RuntimeResolver } from '../src/main/runtime';
import { createAdapter } from '../src/main/harness/registry';
import type { HarnessAdapter, HarnessContext } from '../src/main/harness/types';
import { MissionService, type MissionRecord } from '../src/main/mission-mode/service';
import { AssignmentService } from '../src/main/assignments/service';
import type { CiPort } from '../src/main/mission-mode/ci';
import * as gitExec from '../src/main/git/exec';
import type { MissionGatewayPort } from '../src/main/mission-mode/contracts';
import type { MissionTool, MissionToolArgs } from '../src/shared/mission-mode';
import type { ApprovalDecision, SessionMeta, TranscriptItem, UserInput } from '../src/shared/types';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
// Pass-through, except that the test can make the mission record's write fail.
const disk = vi.hoisted(() => ({ failMission: false, failAssignment: false }));
vi.mock('../src/main/util/fs', async (original) => {
  const real = await original<typeof import('../src/main/util/fs')>();
  return {
    ...real,
    writeJson: vi.fn((file: string, data: unknown, opts?: { mode?: number }) =>
      ((disk.failMission && path.basename(file) === 'mission.json') || (disk.failAssignment && /^a_[a-z0-9]+\.json$/.test(path.basename(file))))
        ? Promise.reject(new Error('disk full')) : real.writeJson(file, data, opts))
  };
});

const DELAY = 40;
const settle = (ms = DELAY * 6) => new Promise((resolve) => setTimeout(resolve, ms));

let tmp: string;
let userData: string;
let repo: string;
let store: SessionStore;
let manager: SessionManager;
let service: MissionService;
let assignments: AssignmentService;
/** GitHub as the CI watch and the merge receipt see it; offline unless a test says otherwise. */
let ciPort: { read: Mock<CiPort['read']>; markReady: Mock<CiPort['markReady']> };
let settings: ReturnType<typeof defaultSettings>;
let runtimes: ReturnType<typeof scripted>[];
let deps: ReturnType<typeof dependencies>;
let gateway: { attach: Mock<MissionGatewayPort['attach']>; revoke: Mock<MissionGatewayPort['revoke']> };

const git = (args: string[], cwd: string) =>
  new Promise<string>((resolve, reject) => execFile('git', args, { cwd }, (e, stdout, stderr) => (e ? reject(new Error(`${args.join(' ')}: ${stderr || e.message}`)) : resolve(String(stdout).trim()))));

function scripted(ctx: HarnessContext) {
  const runtime = {
    ctx,
    /** The session's Mission identity at the moment each message reached the harness. */
    missionAtSend: [] as (SessionMeta['mission'] | undefined)[],
    adapter: {
      id: 'native', busy: false,
      start: vi.fn<HarnessAdapter['start']>(async () => undefined),
      send: vi.fn(async (_input: UserInput) => {
        runtime.missionAtSend.push(ctx.session().mission);
        ctx.emit({ type: 'status', status: 'running' });
      }),
      interrupt: vi.fn(async () => undefined),
      dispose: vi.fn<HarnessAdapter['dispose']>(async () => undefined),
      setModel: vi.fn(async () => undefined),
      setEffort: vi.fn(async () => undefined),
      setPermissionMode: vi.fn(async () => undefined),
    } satisfies HarnessAdapter,
    finish: (status: 'completed' | 'failed' = 'completed') => {
      ctx.emit({ type: 'item.upsert', item: { id: `turn_${Math.random().toString(36).slice(2)}`, kind: 'turn', ts: Date.now(), status } });
      ctx.emit({ type: 'status', status: 'idle' });
    },
  };
  return runtime;
}

function dependencies(sessionStore: SessionStore) {
  return {
    store: sessionStore,
    settings: { get: () => settings, update: vi.fn(async () => settings) } as unknown as SettingsStore,
    runtime: undefined as unknown as RuntimeResolver,
    analytics: { touchSession: vi.fn(), recordUserMessage: vi.fn(), recordUserInputs: vi.fn(), flush: vi.fn(async () => undefined), recordToolCall: vi.fn(), recordTurn: vi.fn(), recordUsage: vi.fn(), recordSubagent: vi.fn() } as unknown as AnalyticsStore,
    getSecret: vi.fn<(_providerId: string) => Promise<string | undefined>>(async () => undefined),
    pushEvent: vi.fn(), pushSessions: vi.fn(), notify: vi.fn(), log: vi.fn(),
  };
}

function boot(sessionStore: SessionStore, deliveryDelayMs = DELAY) {
  deps = dependencies(sessionStore);
  // A fresh store over the same folder, as after an app restart.
  assignments = new AssignmentService({ dir: path.join(userData, 'assignments'), log: vi.fn() });
  let svc: MissionService | undefined;
  const mgr = new SessionManager({ ...deps, mission: () => svc });
  svc = new MissionService({
    sessions: mgr,
    sessionDir: (id) => sessionStore.sessionDir(id),
    settings: () => settings,
    appInstructions: { mission: async () => undefined },
    gateway: () => gateway,
    assignments,
    evidenceDir: path.join(userData, 'assignments', 'evidence'),
    ci: ciPort,
    ciTiming: { pollMs: 25, noChecksGraceMs: 60_000, timeoutMs: 600_000 },
    log: vi.fn(),
    deliveryDelayMs,
  });
  return { mgr, svc };
}

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-mission-svc-')));
  userData = path.join(tmp, 'userData');
  repo = path.join(tmp, 'project');
  await fs.mkdir(repo, { recursive: true });
  await git(['init', '-q'], repo);
  await git(['checkout', '-qb', 'develop'], repo);
  await git(['config', 'user.email', 'test@example.com'], repo);
  await git(['config', 'user.name', 'Test'], repo);
  await git(['config', 'core.autocrlf', 'false'], repo);
  await fs.writeFile(path.join(repo, 'README.md'), '# project\n');
  await git(['add', 'README.md'], repo);
  await git(['commit', '-qm', 'init'], repo);
  store = new SessionStore(userData);
  await store.load();
  settings = defaultSettings();
  runtimes = [];
  gateway = { attach: vi.fn<MissionGatewayPort['attach']>(() => null), revoke: vi.fn<MissionGatewayPort['revoke']>() };
  disk.failMission = false;
  disk.failAssignment = false;
  ciPort = { read: vi.fn<CiPort['read']>(async () => ({ ok: false, error: 'offline' })), markReady: vi.fn<CiPort['markReady']>(async () => ({ ok: true })) };
  ({ mgr: manager, svc: service } = boot(store));
  vi.mocked(createAdapter).mockReset().mockImplementation((_id, ctx) => {
    const runtime = scripted(ctx);
    runtimes.push(runtime);
    return runtime.adapter;
  });
});

afterEach(async () => {
  service.dispose();
  await manager.stopAll();
  await manager.flushPendingPersists();
  vi.restoreAllMocks();
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// ---------------------------------------------------------------------------------------------

const runtimesOf = (sessionId: string) => runtimes.filter((r) => r.ctx.sessionId === sessionId);
const runtimeOf = (sessionId: string) => runtimesOf(sessionId).at(-1)!;
const sent = (sessionId: string) => runtimesOf(sessionId).flatMap((r) => r.adapter.send.mock.calls.map(([input]) => input.text));
const approvalNotices = () => deps.notify.mock.calls.filter(([, title]) => String(title).includes('approval needed'));

async function ordinary(title = 'Plain'): Promise<SessionMeta> {
  return manager.create({ title, config: { harness: 'native', projectRoot: repo, permissionMode: 'full-auto', model: { provider: 'local', model: 'exact-model' } } });
}

/** A Lead whose first turn already ended, so it is idle. */
async function idleLead(task = 'Add a rate limiter to the API'): Promise<{ leadId: string; missionId: string }> {
  const s = await ordinary();
  const { leadId } = await service.start({ sessionId: s.id, input: { text: task } });
  await vi.waitFor(() => expect(sent(leadId)).toHaveLength(1));
  runtimeOf(leadId).finish();
  return { leadId, missionId: manager.get(leadId)!.mission!.missionId };
}

function tool<T extends MissionTool>(sessionId: string, missionId: string, role: 'lead' | 'builder' | 'reviewer', name: T, args: MissionToolArgs[T]) {
  return service.call({ sessionId, missionId, role, tool: name, args });
}

async function startBuilder(leadId: string, missionId: string, title: string, own = false): Promise<{ builderId: string; sessionId: string }> {
  const result = await tool(leadId, missionId, 'lead', 'start_builder', { title, task: `Do ${title}`, ...(own ? { own_worktree: true } : {}) });
  expect(result.isError, result.text).toBeFalsy();
  const view = service.get(leadId)!;
  const b = view.builders.find((x) => x.title === title)!;
  // The renderer finds the Builder by the ids in the result.
  expect(result.text).toContain(b.id);
  expect(result.text).toContain(b.sessionId);
  return { builderId: b.id, sessionId: b.sessionId };
}

const record = async (leadId: string) => JSON.parse(await fs.readFile(path.join(store.sessionDir(leadId), 'mission.json'), 'utf8')) as MissionRecord;
const builderState = (leadId: string, builderId: string) => service.get(leadId)!.builders.find((b) => b.id === builderId)!.state;
const missionItems = async (id: string) => (await manager.transcript(id)).filter((i): i is Extract<TranscriptItem, { kind: 'user' }> => i.kind === 'user' && i.origin === 'mission');

// ---------------------------------------------------------------------------------------------

const node = (code: string) => `node -e "${code}"`;

/** Commits `.github/vocs-code-policy.json` on develop, before the mission starts from it. */
async function commitPolicy(checks: { id: string; run: string; required?: boolean }[]): Promise<void> {
  await fs.mkdir(path.join(repo, '.github'), { recursive: true });
  await fs.writeFile(path.join(repo, '.github', 'vocs-code-policy.json'), JSON.stringify({ version: 1, checks }));
  await git(['add', '.github/vocs-code-policy.json'], repo);
  await git(['commit', '-qm', 'check policy'], repo);
}

/** A Builder's commit in the Lead's worktree. */
async function commitInLead(leadId: string, file: string, content: string): Promise<void> {
  const cwd = manager.get(leadId)!.cwd;
  await fs.mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
  await fs.writeFile(path.join(cwd, file), content);
  await git(['add', file], cwd);
  await git(['-c', 'user.email=b@example.com', '-c', 'user.name=Builder', 'commit', '-qm', `builder: ${file}`], cwd);
}

describe('starting a mission', () => {
  it('turns an empty session into the Lead, in Plan, on its own mission/<slug> worktree, and sends the task as the user', async () => {
    const s = await ordinary();
    const { leadId } = await service.start({ sessionId: s.id, input: { text: 'Add a rate limiter to the API' } });
    expect(leadId).toBe(s.id);
    const lead = manager.get(leadId)!;
    expect(lead.mission).toMatchObject({ role: 'lead', state: 'running' });
    expect(lead.config.permissionMode).toBe('plan');
    expect(lead.worktreeBranch).toMatch(/^mission\/.+/);
    expect(lead.cwd.startsWith(path.join(repo, '.vocs-code', 'worktrees'))).toBe(true);
    expect(await git(['branch', '--list', lead.worktreeBranch!], repo)).toContain(lead.worktreeBranch);
    const saved = await record(leadId);
    expect(saved).toMatchObject({ v: 1, id: lead.mission!.missionId, leadId, state: 'running', git: true, baseBranch: 'develop', leadBranch: lead.worktreeBranch, leadWorktree: lead.cwd, leadWorktreeOwned: true });
    await vi.waitFor(() => expect(sent(leadId)).toEqual(['Add a rate limiter to the API']));
    // The first runtime already ran as the Lead, and the message is the user's own.
    expect(runtimeOf(leadId).missionAtSend[0]).toMatchObject({ role: 'lead' });
    const user = (await manager.transcript(leadId)).find((i) => i.kind === 'user');
    expect(user).toMatchObject({ text: 'Add a rate limiter to the API' });
    expect(user && 'origin' in user ? user.origin : undefined).toBeUndefined();
    const prompt = await service.instructions(lead);
    expect(prompt).toContain('you are the Lead');
    expect(prompt!.trimEnd().split('\n## ').at(-1)).toMatch(/^Mission rules/);
  });

  it('hands a session with history to a new Lead with that conversation, leaving the source untouched', async () => {
    const src = await ordinary('Parser work');
    await manager.send(src.id, { text: 'Explain the parser' });
    runtimeOf(src.id).finish();
    const before = structuredClone(manager.get(src.id)!);
    const { leadId } = await service.start({ sessionId: src.id, input: { text: 'Now split it into modules' } });
    expect(leadId).not.toBe(src.id);
    const lead = manager.get(leadId)!;
    expect(lead.mission).toMatchObject({ role: 'lead', state: 'running' });
    expect(lead.config.permissionMode).toBe('plan');
    expect(lead.worktreeBranch).toMatch(/^mission\//);
    expect(lead.forkedFrom).toBe(src.id);
    await vi.waitFor(() => expect(sent(leadId)).toHaveLength(1));
    // The carried conversation leads the first message; the user's words end it.
    expect(sent(leadId)[0]).toContain('Explain the parser');
    expect(sent(leadId)[0].endsWith('Now split it into modules')).toBe(true);
    const after = manager.get(src.id)!;
    expect(after.mission).toBeUndefined();
    expect({ cwd: after.cwd, worktreeBranch: after.worktreeBranch, config: after.config }).toEqual({ cwd: before.cwd, worktreeBranch: before.worktreeBranch, config: before.config });
    expect(sent(src.id)).toEqual(['Explain the parser']);
  });

  it('creates a New Session Lead without dispatching its prompt until it leads', async () => {
    const meta = await service.createLead({
      config: { harness: 'native', projectRoot: repo, permissionMode: 'plan', useWorktree: true, branchPrefix: 'mission', model: { provider: 'local', model: 'exact-model' } },
      initialPrompt: 'Add pagination to the list endpoint'
    });
    expect(meta.mission).toMatchObject({ role: 'lead' });
    expect(meta.worktreeBranch).toMatch(/^mission\//);
    await vi.waitFor(() => expect(sent(meta.id)).toEqual(['Add pagination to the list endpoint']));
    expect(runtimesOf(meta.id)).toHaveLength(1);
    expect(runtimeOf(meta.id).missionAtSend).toEqual([expect.objectContaining({ role: 'lead' })]);
    expect(await record(meta.id)).toMatchObject({ leadWorktreeOwned: true, leadBranch: meta.worktreeBranch, baseBranch: 'develop' });
  });
});

describe('Builders and host messages', () => {
  it('runs at most three Builders at once', async () => {
    const { leadId, missionId } = await idleLead();
    for (const title of ['one', 'two', 'three']) await startBuilder(leadId, missionId, title);
    const fourth = await tool(leadId, missionId, 'lead', 'start_builder', { title: 'four', task: 'Do four' });
    expect(fourth).toMatchObject({ isError: true });
    expect(fourth.text).toMatch(/At most 3 Builders/);
    expect(service.get(leadId)!.builders).toHaveLength(3);
    expect(manager.list().filter((s) => s.mission?.role === 'builder')).toHaveLength(3);
  });

  it('wakes an idle Lead exactly once for two reports that arrive close together', async () => {
    // A debounce long enough to see: the second report lands well inside it.
    const debounce = 400;
    service.dispose();
    ({ mgr: manager, svc: service } = boot(store, debounce));
    const { leadId, missionId } = await idleLead();
    const b1 = await startBuilder(leadId, missionId, 'api');
    const b2 = await startBuilder(leadId, missionId, 'docs');
    await vi.waitFor(() => expect([sent(b1.sessionId).length, sent(b2.sessionId).length]).toEqual([1, 1]), { timeout: 3_000 });
    expect(sent(b1.sessionId)[0]).toContain('Do api');
    const first = await tool(b1.sessionId, missionId, 'builder', 'report_done', { summary: 'API limited', verification: ['npm test: pass'] });
    await settle(100);
    const second = await tool(b2.sessionId, missionId, 'builder', 'report_done', { summary: 'Docs written', verification: ['npm run lint: pass'] });
    expect([first.isError, second.isError]).toEqual([undefined, undefined]);
    await vi.waitFor(() => expect(sent(leadId)).toHaveLength(2), { timeout: 3_000 });
    await settle(debounce * 2);
    expect(sent(leadId)).toHaveLength(2);
    expect(sent(leadId)[1]).toContain('Builder 1 (b1) "api" reports done');
    expect(sent(leadId)[1]).toContain('Builder 2 (b2) "docs" reports done');
    const cards = await missionItems(leadId);
    expect(cards).toHaveLength(1);
    expect(cards[0].mission).toEqual({ kind: 'report' });
    expect([builderState(leadId, b1.builderId), builderState(leadId, b2.builderId)]).toEqual(['done', 'done']);
  });

  it('holds a question for a busy Lead until its turn ends; the asking Builder waits on the Lead', async () => {
    const s = await ordinary();
    const { leadId } = await service.start({ sessionId: s.id, input: { text: 'Refactor the cache' } });
    await vi.waitFor(() => expect(sent(leadId)).toHaveLength(1));
    const missionId = manager.get(leadId)!.mission!.missionId;
    // The Lead's first turn is still running while it starts a Builder.
    const b1 = await startBuilder(leadId, missionId, 'cache');
    await vi.waitFor(() => expect(sent(b1.sessionId)).toHaveLength(1));
    const asked = await tool(b1.sessionId, missionId, 'builder', 'ask_lead', { question: 'LRU or LFU?' });
    expect(asked.isError).toBeFalsy();
    expect(builderState(leadId, b1.builderId)).toBe('waiting_lead');
    expect(manager.get(b1.sessionId)!.mission?.builderState).toBe('waiting_lead');
    await settle();
    expect(sent(leadId)).toHaveLength(1);
    runtimeOf(leadId).finish();
    await vi.waitFor(() => expect(sent(leadId)).toHaveLength(2));
    expect(sent(leadId)[1]).toContain('LRU or LFU?');
    expect((await missionItems(leadId))[0].mission).toEqual({ kind: 'question', builderId: 'b1' });
  });

  it('tells the Lead when a Builder ends its turn without reporting', async () => {
    const { leadId, missionId } = await idleLead();
    const b1 = await startBuilder(leadId, missionId, 'api');
    await vi.waitFor(() => expect(sent(b1.sessionId)).toHaveLength(1));
    runtimeOf(b1.sessionId).ctx.emit({ type: 'item.upsert', item: { id: 'a1', kind: 'assistant', ts: Date.now(), text: 'I looked around.' } });
    runtimeOf(b1.sessionId).finish();
    await vi.waitFor(() => expect(sent(leadId)).toHaveLength(2));
    expect(sent(leadId)[1]).toMatch(/ended its turn without report_done[\s\S]*I looked around\./);
    expect(builderState(leadId, b1.builderId)).toBe('waiting_lead');
  });

  it('blocks message_builder after the third failed check until the user writes to the Lead', async () => {
    const { leadId, missionId } = await idleLead();
    const b1 = await startBuilder(leadId, missionId, 'api');
    for (let i = 0; i < 2; i++) expect((await tool(leadId, missionId, 'lead', 'record_check', { builderId: 'b1', passed: false })).isError).toBeFalsy();
    const third = await tool(leadId, missionId, 'lead', 'record_check', { builderId: 'b1', passed: false, note: 'still broken' });
    expect(third.text).toMatch(/ask the user/i);
    expect(service.get(leadId)).toMatchObject({ state: 'waiting_user', blockedOnUser: ['b1'] });
    const refused = await tool(leadId, missionId, 'lead', 'message_builder', { builderId: 'b1', text: 'Try again' });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.text).toMatch(/after the user replies/);
    await manager.send(leadId, { text: 'Retry once more with the new API' });
    await vi.waitFor(() => expect(service.get(leadId)).toMatchObject({ state: 'running', blockedOnUser: [] }));
    const allowed = await tool(leadId, missionId, 'lead', 'message_builder', { builderId: 'b1', text: 'Try again' });
    expect(allowed.isError).toBeFalsy();
    expect(service.get(leadId)!.builders[0].failedChecks).toBe(3);
    expect(b1.builderId).toBe('b1');
  });
});

describe('Builder permission requests', () => {
  const options = [
    { id: 'allow', label: 'Allow', kind: 'allow' as const },
    { id: 'always', label: 'Always', kind: 'allow_always' as const },
    { id: 'deny', label: 'Deny', kind: 'deny' as const }
  ];

  async function builderAsks(command: string) {
    const { leadId, missionId } = await idleLead();
    const b1 = await startBuilder(leadId, missionId, 'api');
    await vi.waitFor(() => expect(sent(b1.sessionId)).toHaveLength(1));
    let decision: ApprovalDecision | undefined;
    const cwd = manager.get(leadId)!.cwd;
    void runtimeOf(b1.sessionId).ctx.requestApproval({ kind: 'command', title: `Run ${command}`, command, cwd, options }).then((d) => { decision = d; });
    await vi.waitFor(() => expect(sent(leadId)).toHaveLength(2));
    const requestId = /Request id: (\S+)/.exec(sent(leadId)[1])?.[1];
    expect(requestId).toBeTruthy();
    return { leadId, missionId, b1, requestId: requestId!, decision: () => decision };
  }

  it('runs a request confined to the mission once the Lead allows it, without asking the user', async () => {
    const { leadId, missionId, b1, requestId, decision } = await builderAsks('rm -rf build');
    expect(sent(leadId)[1]).toContain('The Builder waits for you');
    expect(approvalNotices()).toHaveLength(0);
    const answered = await tool(leadId, missionId, 'lead', 'answer_request', { requestId, decision: 'allow' });
    expect(answered.isError).toBeFalsy();
    await vi.waitFor(() => expect(decision()).toEqual({ optionId: 'allow' }));
    const card = (await manager.transcript(b1.sessionId)).find((i) => i.kind === 'approval' && i.id === requestId);
    expect(card).toMatchObject({ decidedBy: 'lead', request: { mission: { route: 'lead', status: 'with_lead' } } });
    expect(approvalNotices()).toHaveLength(0);
  });

  it('keeps a publish request with the user: the Lead’s allow is only a recommendation', async () => {
    const { leadId, missionId, b1, requestId, decision } = await builderAsks('git push origin HEAD');
    expect(approvalNotices()).toHaveLength(1);
    expect(sent(leadId)[1]).toContain('Only the user can approve this');
    const answered = await tool(leadId, missionId, 'lead', 'answer_request', { requestId, decision: 'allow', note: 'Needed for the release check' });
    expect(answered.isError).toBeFalsy();
    await settle();
    expect(decision()).toBeUndefined();
    expect(approvalNotices()).toHaveLength(1);
    const card = (await manager.transcript(b1.sessionId)).find((i) => i.kind === 'approval' && i.id === requestId);
    expect(card).toMatchObject({ request: { mission: { route: 'user', status: 'with_user', recommendation: { verdict: 'allow', note: 'Needed for the release check' } } } });
    expect(card && 'decision' in card ? card.decision : undefined).toBeUndefined();
    const mirror = (await manager.transcript(leadId)).find((i) => i.kind === 'approval' && i.id === requestId);
    expect(mirror).toMatchObject({ request: { sessionId: b1.sessionId, mission: { recommendation: { verdict: 'allow' } } } });
    expect(service.get(leadId)!.state).toBe('waiting_user');
    // The user answers on the mirrored card: the Builder's request is the one that resolves.
    await manager.respondApproval(b1.sessionId, requestId, { optionId: 'deny' });
    await vi.waitFor(() => expect(decision()).toEqual({ optionId: 'deny' }));
    await vi.waitFor(async () => expect((await manager.transcript(leadId)).find((i) => i.kind === 'approval' && i.id === requestId)).toMatchObject({ decision: { optionId: 'deny' }, decidedBy: 'user', decidedAt: expect.any(Number) }));
    await vi.waitFor(() => expect(service.get(leadId)!.state).toBe('running'));
  });
});

describe('restart and persistence', () => {
  it('comes back interrupted without dispatching anything, and Resume sends one message naming each Builder', async () => {
    const { leadId, missionId } = await idleLead();
    const b1 = await startBuilder(leadId, missionId, 'api');
    const b2 = await startBuilder(leadId, missionId, 'docs', true);
    await vi.waitFor(() => expect([sent(b1.sessionId).length, sent(b2.sessionId).length]).toEqual([1, 1]));
    const b2Branch = manager.get(b2.sessionId)!.worktreeBranch!;
    expect(b2Branch).toMatch(/^mission\/.+-b2$/);
    // Quit: the service stops listening first, then the sessions stop.
    service.dispose();
    await manager.stopAll();
    await manager.flushPendingPersists();

    const reloaded = new SessionStore(userData);
    await reloaded.load();
    vi.mocked(createAdapter).mockClear();
    runtimes = [];
    ({ mgr: manager, svc: service } = boot(reloaded));
    store = reloaded;
    await service.recover();
    expect(service.get(leadId)).toMatchObject({ state: 'interrupted' });
    expect(service.get(leadId)!.builders.map((b) => b.state)).toEqual(['stopped', 'stopped']);
    expect(manager.get(leadId)!.mission?.state).toBe('interrupted');
    expect(manager.get(b1.sessionId)!.mission?.builderState).toBe('stopped');
    expect((await record(leadId)).state).toBe('interrupted');
    expect(service.identity(leadId)).toEqual({ missionId, role: 'lead' });
    expect(service.identity(b1.sessionId)).toBeNull();
    await settle();
    expect(createAdapter).not.toHaveBeenCalled();

    await service.resume(leadId);
    expect(sent(leadId)).toHaveLength(1);
    expect(sent(leadId)[0]).toContain('Builder 1 "api" (b1): was working; shares your worktree.');
    expect(sent(leadId)[0]).toContain(`Builder 2 "docs" (b2): was working; own worktree on \`${b2Branch}\`, not landed.`);
    expect((await missionItems(leadId)).map((i) => i.mission)).toEqual([{ kind: 'resume' }]);
    expect(service.get(leadId)!.state).toBe('running');
    await settle();
    expect(sent(leadId)).toHaveLength(1);
    expect(vi.mocked(createAdapter).mock.calls.map(([, ctx]) => ctx.sessionId)).toEqual([leadId]);
    await expect(service.resume(leadId)).rejects.toThrow(/Only an interrupted mission/);
  });

  it('recovers every other mission when one of them fails to load', async () => {
    const first = await idleLead('Add a rate limiter to the API');
    const second = await idleLead('Write the release notes');
    service.dispose();
    await manager.stopAll();
    await manager.flushPendingPersists();
    const reloaded = new SessionStore(userData);
    await reloaded.load();
    vi.mocked(createAdapter).mockClear();
    runtimes = [];
    ({ mgr: manager, svc: service } = boot(reloaded));
    store = reloaded;
    // The first mission recovered hits a failure while its rows are updated.
    vi.spyOn(manager, 'setMission').mockImplementationOnce(() => { throw new Error('injected row failure'); });
    await expect(service.recover()).resolves.toBeUndefined();
    expect([first, second].map(({ leadId }) => service.get(leadId)?.state)).toEqual(['interrupted', 'interrupted']);
    await settle();
    expect(createAdapter).not.toHaveBeenCalled();
  });

  it('runs at startup only once the session-list push fan-out exists', () => {
    // recover() updates the Lead and Builder rows (setMission), which pushes the session list
    // through index.ts's fan-out. Declared after recovery, that first push threw: recovery stopped
    // after one mission, whose sessions were never indexed, so their events were dropped.
    const source = readFileSync(path.join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8');
    const fanOut = source.indexOf('const pushAll = ');
    const recovery = source.indexOf('missionRef.recover()');
    expect(fanOut, 'index.ts must declare the push fan-out').toBeGreaterThan(-1);
    expect(recovery, 'index.ts must recover the missions at startup').toBeGreaterThan(-1);
    expect(fanOut).toBeLessThan(recovery);
  });

  it('leaves the mission unchanged and reports it when the record cannot be written', async () => {
    const { leadId, missionId } = await idleLead();
    const b1 = await startBuilder(leadId, missionId, 'api');
    await vi.waitFor(() => expect(sent(b1.sessionId)).toHaveLength(1));
    disk.failMission = true;
    const check = await tool(leadId, missionId, 'lead', 'record_check', { builderId: 'b1', passed: false });
    expect(check).toMatchObject({ isError: true });
    expect(check.text).toMatch(/could not be saved.*nothing changed/);
    const asked = await tool(b1.sessionId, missionId, 'builder', 'ask_lead', { question: 'Which header?' });
    expect(asked).toMatchObject({ isError: true });
    expect(service.get(leadId)!.builders[0]).toMatchObject({ state: 'working', failedChecks: 0 });
    expect(manager.get(b1.sessionId)!.mission?.builderState).toBe('working');
    await settle();
    expect(sent(leadId)).toHaveLength(1);
    disk.failMission = false;
    expect((await tool(leadId, missionId, 'lead', 'record_check', { builderId: 'b1', passed: false })).isError).toBeFalsy();
    expect(service.get(leadId)!.builders[0].failedChecks).toBe(1);
    expect((await record(leadId)).builders[0].failedChecks).toBe(1);
  });
});

describe('Assignments', () => {
  /** Quit and start again over the same folders: sessions, mission records and Assignments reload. */
  async function restart(): Promise<void> {
    service.dispose();
    await manager.stopAll();
    await manager.flushPendingPersists();
    await assignments.idle();
    const reloaded = new SessionStore(userData);
    await reloaded.load();
    runtimes = [];
    ({ mgr: manager, svc: service } = boot(reloaded));
    store = reloaded;
    await assignments.load();
    await service.recover();
    await assignments.idle();
  }

  it('gives a mission exactly one Classic Assignment with the request, and keeps it through restart and Resume', async () => {
    const { leadId, missionId } = await idleLead('Add a rate limiter to the API');
    await assignments.idle();
    expect(assignments.list()).toHaveLength(1);
    const a = assignments.forMission(missionId)!;
    expect(a).toMatchObject({
      rev: 1,
      title: 'Add a rate limiter to the API',
      brief: 'Add a rate limiter to the API',
      source: { kind: 'mission' },
      preset: { id: 'classic', version: 1 },
      status: 'running',
      projectRoot: repo,
      baseBranch: 'develop',
      branch: manager.get(leadId)!.worktreeBranch,
      runs: [{ missionId, leadId }]
    });

    await restart();
    expect(assignments.list()).toHaveLength(1);
    expect(assignments.forMission(missionId)).toMatchObject({ id: a.id, rev: 2, status: 'interrupted', queue: 'needs_you' });
    await service.resume(leadId);
    await assignments.idle();
    expect(assignments.get(a.id)).toMatchObject({ rev: 3, status: 'running' });

    await restart();
    expect(assignments.list().map((x) => x.id)).toEqual([a.id]);
    const { events } = (await assignments.detail(a.id))!;
    expect(events.map((e) => [e.type, e.rev, e.from, e.to])).toEqual([
      ['assignment.created', 1, undefined, 'running'],
      ['run.started', 1, undefined, undefined],
      ['assignment.status', 2, 'running', 'interrupted'],
      ['assignment.status', 3, 'interrupted', 'running'],
      ['assignment.status', 4, 'running', 'interrupted']
    ]);
  });

  it('backfills an Assignment for a mission that predates them, once', async () => {
    const { leadId, missionId } = await idleLead('Write the release notes');
    await assignments.idle();
    // As if the app that started this mission had no Assignments yet.
    await fs.rm(path.join(userData, 'assignments'), { recursive: true, force: true });
    await restart();
    const a = assignments.forMission(missionId)!;
    expect(a).toMatchObject({ source: { kind: 'backfill' }, status: 'interrupted', title: manager.get(leadId)!.title });
    expect(a.brief).toBeUndefined();
    await restart();
    expect(assignments.list().map((x) => x.id)).toEqual([a.id]);
  });

  it('marks the Assignment merged, as GitHub reported, when the open PR merges', async () => {
    const { leadId, missionId } = await idleLead('Add pagination');
    // A PR opened before the app restarted (publishing needs a remote and gh, which this repo has not).
    service.dispose();
    await manager.stopAll();
    await manager.flushPendingPersists();
    const saved = await record(leadId);
    await fs.writeFile(path.join(store.sessionDir(leadId), 'mission.json'), JSON.stringify({ ...saved, state: 'pr_open', pr: { url: 'https://github.com/o/r/pull/7', number: 7 } }));
    await restart();
    expect(assignments.forMission(missionId)).toMatchObject({ status: 'pr_open', queue: 'needs_you', pr: { url: 'https://github.com/o/r/pull/7' } });

    ciPort.read.mockResolvedValue({ ok: true, head: 'a'.repeat(40), draft: false, state: 'MERGED', checks: [], mergeSha: 'b'.repeat(40) });
    service.gitState(manager.get(leadId)!, { pr: true, merged: true });
    await vi.waitFor(() => expect(service.get(leadId)?.state ?? 'ended').toBe('ended'));
    await vi.waitFor(async () => {
      await assignments.idle();
      expect(assignments.forMission(missionId)).toMatchObject({ status: 'merged', queue: 'done', pr: { outcome: 'merged' } });
    });
    expect((await record(leadId)).prOutcome).toBe('merged');
    // What actually landed, as GitHub reported it.
    expect((await record(leadId)).pr?.mergeSha).toBe('b'.repeat(40));
    expect(assignments.forMission(missionId)!.pr).toMatchObject({ outcome: 'merged', mergeSha: 'b'.repeat(40) });
    const a = assignments.forMission(missionId)!;
    expect(a.runs[0].endedAt).toEqual(expect.any(Number));
    expect((await assignments.detail(a.id))!.events.at(-1)).toMatchObject({ type: 'assignment.status', from: 'pr_open', to: 'merged', actor: { kind: 'github' } });
  });

  it('never lets an Assignment failure fail or change a mission', async () => {
    vi.spyOn(assignments, 'missionChanged').mockImplementation(() => { throw new Error('injected Assignment failure'); });
    const { leadId, missionId } = await idleLead('Add caching');
    expect(sent(leadId)).toEqual(['Add caching']);
    expect(service.get(leadId)).toMatchObject({ id: missionId, state: 'running' });
    expect((await stopAndRead(leadId)).state).toBe('stopped');
  });

  async function stopAndRead(leadId: string) {
    await service.stop(leadId);
    return record(leadId);
  }

  it('stops the Assignment, and keeps it, when the Lead session is deleted', async () => {
    const { leadId, missionId } = await idleLead('Refactor the parser');
    await assignments.idle();
    await manager.delete(leadId);
    await vi.waitFor(async () => {
      await assignments.idle();
      expect(assignments.forMission(missionId)).toMatchObject({ status: 'stopped', queue: 'done' });
    });
    const a = assignments.forMission(missionId)!;
    expect((await assignments.detail(a.id))!.events.map((e) => e.type)).toContain('run.removed');
    await restart();
    expect(assignments.forMission(missionId)).toMatchObject({ id: a.id, status: 'stopped' });
  });
});

describe('repository checks', () => {
  const report = { task: 'Add a limiter', done: ['Limiter'], decisions: [], files: ['src/limit.ts'], verification: ['npm test: pass'] };

  it('has nothing to run without a policy, and finishing is unchanged', async () => {
    const { leadId, missionId } = await idleLead();
    const result = await tool(leadId, missionId, 'lead', 'run_checks', {});
    expect(result).toMatchObject({ isError: true });
    expect(result.text).toMatch(/no check policy \(\.github\/vocs-code-policy\.json/);
    expect((await tool(leadId, missionId, 'lead', 'finish_mission', report)).text).toMatch(/^Finishing: the app will push/);
    await vi.waitFor(() => expect(service.get(leadId)!.state).toBe('done_local'));
    expect((await record(leadId)).checks).toBeUndefined();
  });

  it('runs the policy on the Lead’s commit, tells the Lead, and records the run on the Assignment', async () => {
    await commitPolicy([{ id: 'unit', run: node("console.log('all green')") }, { id: 'docs', run: node('process.exit(1)'), required: false }]);
    const { leadId, missionId } = await idleLead();
    const head = await git(['rev-parse', 'HEAD'], manager.get(leadId)!.cwd);
    const started = await tool(leadId, missionId, 'lead', 'run_checks', {});
    expect(started.isError, started.text).toBeFalsy();
    expect(started.text).toMatch(/^Running 2 check\(s\) from the repository's policy on [0-9a-f]{9}/);
    await vi.waitFor(() => expect(sent(leadId)).toHaveLength(2), { timeout: 15_000 });
    expect(sent(leadId)[1]).toMatch(/The repository checks on [0-9a-f]{9} passed:\n- unit PASS \(\d+s\)\n- docs \(optional\) FAIL/);
    const saved = (await record(leadId)).checks!;
    expect(saved).toMatchObject({ sha: head, outcome: 'pass' });
    expect(existsSync(path.join(userData, 'assignments', 'evidence', missionId, saved.runId, 'record.json'))).toBe(true);

    await assignments.idle();
    const a = assignments.forMission(missionId)!;
    expect(a.checks).toMatchObject({ runId: saved.runId, sha: head, outcome: 'pass' });
    expect((await assignments.detail(a.id))!.events.at(-1)).toMatchObject({ type: 'checks.recorded', sha: head, outcome: 'pass', actor: { kind: 'app' } });
  });

  it('publishes only when the required checks pass, and the work cannot weaken its own checks', async () => {
    await commitPolicy([{ id: 'unit', run: node("process.exit(require('fs').existsSync('fixed.txt') ? 0 : 1)") }]);
    const { leadId, missionId } = await idleLead();
    // A Builder rewrites the policy on the mission branch to drop the failing check.
    await commitInLead(leadId, '.github/vocs-code-policy.json', JSON.stringify({ version: 1, checks: [{ id: 'unit', run: node('process.exit(0)') }] }));

    const first = await tool(leadId, missionId, 'lead', 'finish_mission', report);
    expect(first.text).toMatch(/runs the repository's required checks on your branch, then will push the branch and open the PR only if they pass/);
    await vi.waitFor(() => expect(sent(leadId)).toHaveLength(2), { timeout: 15_000 });
    expect(sent(leadId)[1]).toMatch(/^finish_mission did not publish\. The repository checks on [0-9a-f]{9} failed:\n- unit FAIL/);
    expect(service.get(leadId)!.state).toBe('running');
    expect((await record(leadId))).toMatchObject({ checks: { outcome: 'fail' } });
    expect((await record(leadId)).report).toBeUndefined();

    runtimeOf(leadId).finish();
    await commitInLead(leadId, 'fixed.txt', 'fixed\n');
    expect((await tool(leadId, missionId, 'lead', 'finish_mission', report)).isError).toBeFalsy();
    await vi.waitFor(() => expect(service.get(leadId)!.state).toBe('done_local'), { timeout: 15_000 });
    const saved = await record(leadId);
    expect(saved.checks).toMatchObject({ outcome: 'pass', sha: await git(['rev-parse', 'HEAD'], manager.get(leadId)!.cwd) });
    expect(saved.report).toMatch(/## Verification\n- App-run checks on `[0-9a-f]{12}` \(repository policy `\.github\/vocs-code-policy\.json`\):\n  - unit PASS/);
    expect(saved.report).toContain('- npm test: pass');
  });

  it('refuses to run on uncommitted work or while a shared Builder works', async () => {
    await commitPolicy([{ id: 'unit', run: node('process.exit(0)') }]);
    const { leadId, missionId } = await idleLead();
    await fs.writeFile(path.join(manager.get(leadId)!.cwd, 'scratch.txt'), 'wip');
    expect((await tool(leadId, missionId, 'lead', 'run_checks', {})).text).toMatch(/uncommitted changes \(scratch\.txt\)/);
    await fs.rm(path.join(manager.get(leadId)!.cwd, 'scratch.txt'));
    await startBuilder(leadId, missionId, 'api');
    expect((await tool(leadId, missionId, 'lead', 'run_checks', {})).text).toMatch(/Builder 1 \(b1\) still works in your worktree.*Wait for it to report first/);
  });
});

describe('Issue→PR', () => {
  const config = () => ({ harness: 'native' as const, projectRoot: repo, permissionMode: 'plan' as const, model: { provider: 'local', model: 'exact-model' } });
  const report = { task: 'Fix the login redirect', done: ['Redirect fixed'], decisions: [], files: ['src/login.ts'], verification: ['npm test: pass'] };
  const reviewerOf = (missionId: string) => manager.list().find((s) => s.mission?.missionId === missionId && s.mission.role === 'reviewer');

  /** An Issue→PR mission whose Lead finished its first turn. */
  async function issuePr(variant: 'feature' | 'bug' | 'investigate' = 'bug', key = `key-${Math.random().toString(36).slice(2, 12)}`) {
    const created = await service.createAssignment({ idempotencyKey: key, config: config(), brief: 'Fix the login redirect', criteria: ['Logged-in users land on /home'], variant, issueUrl: 'https://github.com/acme/app/issues/42' });
    await vi.waitFor(() => expect(sent(created.leadId)).toHaveLength(1));
    runtimeOf(created.leadId).finish();
    return created;
  }

  function review(reviewerId: string, missionId: string, verdict: 'approve' | 'changes', findings: { severity: 'blocking' | 'suggestion'; issue: string; file?: string }[] = []) {
    return tool(reviewerId, missionId, 'reviewer', 'submit_review', { verdict, summary: verdict === 'approve' ? 'Looks right.' : 'Not yet.', findings });
  }

  it('needs a check policy, starts once per idempotency key, and carries the request to the Lead and the Assignment', async () => {
    await expect(service.createAssignment({ idempotencyKey: 'key-nopolicy', config: config(), brief: 'Fix it' })).rejects.toThrow(/needs the repository's check policy/);
    expect(manager.list()).toHaveLength(0);

    await commitPolicy([{ id: 'unit', run: node('process.exit(0)') }]);
    const req = { idempotencyKey: 'key-once-only', config: config(), brief: 'Fix the login redirect', criteria: ['Logged-in users land on /home'], variant: 'bug' as const, issueUrl: 'https://github.com/acme/app/issues/42' };
    const gh = vi.spyOn(gitExec, 'gh');
    const [a, b] = await Promise.all([service.createAssignment({ ...req, createIssue: true }), service.createAssignment(req)]);
    expect(b).toEqual(a);
    expect(gh).not.toHaveBeenCalled();
    expect(manager.list().filter((s) => s.mission?.role === 'lead')).toHaveLength(1);
    await vi.waitFor(() => expect(sent(a.leadId)).toHaveLength(1));
    expect(sent(a.leadId)[0]).toBe('Fix the login redirect\n\nIssue: https://github.com/acme/app/issues/42\n\nAcceptance criteria:\n- Logged-in users land on /home');
    expect(await record(a.leadId)).toMatchObject({ preset: { id: 'issue_pr', variant: 'bug' }, stage: 'working', brief: { text: 'Fix the login redirect', criteria: ['Logged-in users land on /home'] }, assignmentKey: 'key-once-only' });
    expect(await service.instructions(manager.get(a.leadId)!)).toMatch(/## This mission: Issue → PR, bug[\s\S]*a test reproduces the bug and fails without the fix/);

    await assignments.idle();
    expect(assignments.forMission(a.missionId)).toMatchObject({ source: { kind: 'request', issueUrl: 'https://github.com/acme/app/issues/42' }, preset: { id: 'issue_pr', variant: 'bug' }, criteria: ['Logged-in users land on /home'], stage: 'working', brief: 'Fix the login redirect' });

    // A retry after a restart answers with the same mission.
    runtimeOf(a.leadId).finish();
    service.dispose();
    await manager.stopAll();
    await manager.flushPendingPersists();
    await assignments.idle();
    const reloaded = new SessionStore(userData);
    await reloaded.load();
    ({ mgr: manager, svc: service } = boot(reloaded));
    store = reloaded;
    await assignments.load();
    await service.recover();
    await expect(service.createAssignment(req)).resolves.toEqual(a);
    expect(manager.list().filter((s) => s.mission?.role === 'lead')).toHaveLength(1);
  });

  it('refuses a chat handoff into a different project before creating a Lead or issue', async () => {
    const other = path.join(tmp, 'other-project');
    await git(['clone', '-q', repo, other], tmp);
    const source = await manager.create({ config: { ...config(), projectRoot: other } });
    const gh = vi.spyOn(gitExec, 'gh');
    const req = { idempotencyKey: 'key-chat-project', config: config(), brief: 'Investigate the redirect', variant: 'investigate' as const };
    await expect(service.createAssignment(req, { sourceSessionId: source.id })).rejects.toThrow(/same project/);
    expect(manager.list().map((s) => s.id)).toEqual([source.id]);
    expect(runtimes).toHaveLength(0);
    expect(gh).not.toHaveBeenCalled();
    await assignments.idle();
    expect(assignments.list()).toEqual([]);
  });

  it('launches a chat handoff from the resolved project rather than its alias', async () => {
    const alias = path.join(tmp, 'project-alias');
    await fs.symlink(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const source = await manager.create({ config: config() });
    const req = { idempotencyKey: 'key-chat-alias', config: { ...config(), projectRoot: alias }, brief: 'Investigate the redirect', variant: 'investigate' as const };
    const { leadId } = await service.createAssignment(req, { sourceSessionId: source.id });
    expect(manager.get(leadId)?.config.projectRoot).toBe(repo);
    expect(manager.get(source.id)?.mission).toBeUndefined();
  });

  it.each([false, true])('recovers a chat handoff without a saved Assignment (Lead role write lost: %s)', async (loseLeadRole) => {
    const source = await manager.create({ config: config() });
    const req = { idempotencyKey: 'key-chat-retry', config: config(), brief: 'Investigate the redirect', variant: 'investigate' as const, issueUrl: 'https://github.com/acme/app/issues/42', criteria: ['Identify the redirect owner'] };
    disk.failAssignment = true;
    const handoff = { sourceSessionId: source.id };
    await expect(service.createAssignment(req, handoff)).rejects.toThrow(/Assignment link was not saved/);
    const lead = manager.list().find((s) => s.mission?.role === 'lead')!;
    const created = { leadId: lead.id, missionId: lead.mission!.missionId };
    await vi.waitFor(() => expect(sent(created.leadId)).toHaveLength(1));
    await expect(manager.delete(lead.id)).rejects.toThrow(/Assignment link was not saved/);
    await assignments.idle();
    expect(assignments.list()).toEqual([]);
    expect(manager.get(source.id)?.mission).toBeUndefined();

    service.dispose();
    await manager.stopAll();
    await manager.flushPendingPersists();
    if (loseLeadRole) await store.upsert({ ...lead, mission: undefined });
    const reloaded = new SessionStore(userData);
    await reloaded.load();
    ({ mgr: manager, svc: service } = boot(reloaded));
    await assignments.load();
    await service.recover();
    await assignments.idle();
    expect(assignments.list()).toEqual([]);
    disk.failAssignment = false;
    const runtimesBeforeRetry = runtimes.length;
    await expect(Promise.all([service.createAssignment(req, handoff), service.createAssignment(req, handoff)])).resolves.toEqual([created, created]);
    await assignments.idle();
    expect(runtimes).toHaveLength(runtimesBeforeRetry);
    expect(manager.list().filter((s) => s.mission?.role === 'lead')).toHaveLength(1);
    expect(assignments.list()).toEqual([expect.objectContaining({ source: { kind: 'request', sessionId: source.id, issueUrl: req.issueUrl }, status: 'interrupted' })]);
    const saved = new AssignmentService({ dir: path.join(userData, 'assignments'), log: vi.fn() });
    await saved.load();
    expect(saved.forMission(created.missionId)).toEqual(expect.objectContaining({ source: { kind: 'request', sessionId: source.id, issueUrl: req.issueUrl } }));
    if (loseLeadRole) {
      await service.resume(created.leadId);
      const text = runtimes.at(-1)!.adapter.send.mock.calls[0]?.[0].text;
      expect(text).toContain('Investigate the redirect');
      expect(text).toContain(req.issueUrl);
      expect(text).toContain('Identify the redirect owner');
    }
  });

  it('creates one issue after policy validation and links it on retry when Lead setup fails', async () => {
    await git(['remote', 'add', 'origin', 'git@github.com:acme/app.git'], repo);
    const url = 'https://github.com/acme/renamed-app/issues/73';
    const gh = vi.spyOn(gitExec, 'gh').mockResolvedValue({ code: 0, stdout: `${url}\n`, stderr: '' });
    const req = { idempotencyKey: 'key-create-issue', config: config(), brief: 'Fix checkout\n\nUse the new redirect.', criteria: ['Returns to /home'], createIssue: true };
    await expect(service.createAssignment(req)).rejects.toThrow(/needs the repository's check policy/);
    expect(gh).not.toHaveBeenCalled();
    expect(manager.list()).toHaveLength(0);

    await commitPolicy([{ id: 'unit', run: node('process.exit(0)') }]);
    disk.failMission = true;
    await expect(service.createAssignment(req)).rejects.toThrow(url);
    expect(manager.list()).toHaveLength(0);
    expect(gh.mock.calls).toEqual([[repo, ['api', '--hostname', 'github.com', '--method', 'POST', 'repos/acme/app/issues', '--input', '-', '--jq', '.html_url'], 30_000, JSON.stringify({ title: 'Fix checkout', body: 'Fix checkout\n\nUse the new redirect.\n\n## Acceptance criteria\n\n- [ ] Returns to /home' })]]);

    disk.failMission = false;
    await expect(service.createAssignment({ ...req, brief: 'A different request' })).rejects.toThrow(/original request/);
    const [a, b] = await Promise.all([service.createAssignment(req), service.createAssignment(req)]);
    expect(b).toEqual(a);
    expect(gh).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(sent(a.leadId)[0]).toContain(`Issue: ${url}`));
    await assignments.idle();
    expect(assignments.forMission(a.missionId)?.source).toEqual({ kind: 'request', issueUrl: url });
  });

  it('starts no Lead if issue creation fails, and can start without an issue instead', async () => {
    await commitPolicy([{ id: 'unit', run: node('process.exit(0)') }]);
    const req = { idempotencyKey: 'key-issue-fail', config: config(), brief: 'Fix it', createIssue: true };
    const gh = vi.spyOn(gitExec, 'gh').mockResolvedValue({ code: null, timedOut: true, stdout: '', stderr: 'timed out' });
    await expect(service.createAssignment(req)).rejects.toThrow(/GitHub origin remote/);
    expect(gh).not.toHaveBeenCalled();
    await git(['remote', 'add', 'origin', 'https://github.com/acme/app.git'], repo);
    await expect(service.createAssignment(req)).rejects.toThrow(/Could not confirm.*GitHub issue/);
    await expect(service.createAssignment(req)).rejects.toThrow(/Could not confirm.*GitHub issue/);
    expect(gh).toHaveBeenCalledTimes(1);
    expect(manager.list()).toHaveLength(0);
    const a = await service.createAssignment({ ...req, createIssue: false });
    await assignments.idle();
    expect(assignments.forMission(a.missionId)?.source).toEqual({ kind: 'request' });
    expect(gh).toHaveBeenCalledTimes(1);
  });

  it.each(['develop', 'detached'] as const)('pins the validated commit and %s base while GitHub creates the issue', async (base) => {
    await git(['branch', 'no-policy'], repo);
    await commitPolicy([{ id: 'unit', run: node('process.exit(0)') }]);
    const sha = await git(['rev-parse', 'HEAD'], repo);
    if (base === 'detached') await git(['checkout', '--detach'], repo);
    await git(['remote', 'add', 'origin', 'https://github.com/acme/app.git'], repo);
    vi.spyOn(gitExec, 'gh').mockImplementation(async () => {
      await git(['checkout', 'no-policy'], repo);
      return { code: 0, stdout: 'https://github.com/acme/app/issues/73', stderr: '' };
    });
    const a = await service.createAssignment({ idempotencyKey: 'key-issue-pinned-head', config: config(), brief: 'Fix it', createIssue: true });
    const saved = await record(a.leadId);
    expect(saved.startSha).toBe(sha);
    if (base === 'detached') expect(saved).not.toHaveProperty('baseBranch');
    else expect(saved.baseBranch).toBe(base);
    expect(await git(['rev-parse', 'HEAD'], manager.get(a.leadId)!.cwd)).toBe(sha);
  });

  it('reviews before it verifies: changes go back to the Lead, a new commit is reviewed again, and approval leads to the checks and the PR', async () => {
    await commitPolicy([{ id: 'unit', run: node('process.exit(0)') }]);
    const { leadId, missionId } = await issuePr();
    await commitInLead(leadId, 'src/login.ts', 'redirect("/home")\n');
    const first = await tool(leadId, missionId, 'lead', 'finish_mission', report);
    expect(first.text).toMatch(/^Review requested for [0-9a-f]{9}/);
    await vi.waitFor(() => expect(reviewerOf(missionId)).toBeDefined());
    const reviewer = reviewerOf(missionId)!;
    expect(reviewer).toMatchObject({ cwd: manager.get(leadId)!.cwd, mission: { role: 'reviewer', leadId, builderState: 'working' }, config: { permissionMode: 'plan', harness: 'native' } });
    await expect(manager.setPermissionMode(reviewer.id, 'auto')).rejects.toThrow(/Reviewer always runs in Plan/);
    await vi.waitFor(() => expect(sent(reviewer.id)).toHaveLength(1));
    expect(sent(reviewer.id)[0]).toMatch(/^Review request 1: candidate commit [0-9a-f]{40}\.[\s\S]*Fix the login redirect[\s\S]*- Logged-in users land on \/home/);
    expect(await service.instructions(reviewer)).toMatch(/you are the Reviewer[\s\S]*a test reproduces the bug/);
    expect(service.identity(reviewer.id)).toEqual({ missionId, role: 'reviewer' });

    const diff = await tool(reviewer.id, missionId, 'reviewer', 'review_diff', {});
    expect(diff.text).toContain('src/login.ts');
    // Lead tools are not the Reviewer's, and the verdict must match the findings.
    expect((await tool(reviewer.id, missionId, 'reviewer', 'finish_mission' as never, report as never)).isError).toBe(true);
    expect((await review(reviewer.id, missionId, 'approve', [{ severity: 'blocking', issue: 'No test' }])).text).toMatch(/approve only when nothing blocks/);
    expect((await review(reviewer.id, missionId, 'changes', [{ severity: 'suggestion', issue: 'Rename' }])).text).toMatch(/needs at least one blocking finding/);

    expect((await review(reviewer.id, missionId, 'changes', [{ severity: 'blocking', issue: 'No regression test for the redirect', file: 'src/login.ts' }])).isError).toBeFalsy();
    await vi.waitFor(() => expect(sent(leadId)).toHaveLength(2));
    expect(sent(leadId)[1]).toMatch(/The Reviewer asked for changes on [0-9a-f]{9} \(round 1 of 3\)[\s\S]*- No regression test for the redirect \(src\/login\.ts\)[\s\S]*call finish_mission again/);
    expect(service.get(leadId)).toMatchObject({ stage: 'working', review: { status: 'changes', changesRounds: 1, blocking: 1 } });
    expect(manager.get(reviewer.id)!.mission?.builderState).toBe('done');
    // Nothing was published.
    expect((await record(leadId)).state).toBe('running');

    runtimeOf(leadId).finish();
    runtimeOf(reviewer.id).finish();
    await commitInLead(leadId, 'test/login.test.ts', 'test("redirect")\n');
    expect((await tool(leadId, missionId, 'lead', 'finish_mission', report)).text).toMatch(/^Review requested/);
    await vi.waitFor(() => expect(sent(reviewer.id)).toHaveLength(2));
    expect(sent(reviewer.id)[1]).toMatch(/^Review request 2[\s\S]*Your findings on the previous candidate[\s\S]*\[blocking\] No regression test/);
    expect(reviewerOf(missionId)!.id).toBe(reviewer.id);

    expect((await review(reviewer.id, missionId, 'approve', [{ severity: 'suggestion', issue: 'Name the constant' }])).isError).toBeFalsy();
    await vi.waitFor(() => expect(service.get(leadId)!.state).toBe('done_local'), { timeout: 15_000 });
    const saved = await record(leadId);
    expect(saved).toMatchObject({ stage: 'published', review: { status: 'approved' }, checks: { outcome: 'pass' } });
    expect(saved.checks!.sha).toBe(saved.review!.sha);
    expect(saved.pendingReport).toBeUndefined();
    expect(saved.report).toMatch(/App-run checks on/);

    await assignments.idle();
    const a = assignments.forMission(missionId)!;
    expect(a).toMatchObject({ stage: 'published', review: { status: 'approved', changesRounds: 1 } });
    const events = (await assignments.detail(a.id))!.events;
    expect(events.filter((e) => e.type.startsWith('review.')).map((e) => [e.type, e.verdict])).toEqual([
      ['review.requested', undefined],
      ['review.returned', 'changes'],
      ['review.requested', undefined],
      ['review.returned', 'approve']
    ]);
    expect(events.some((e) => e.type === 'checks.recorded' && e.outcome === 'pass')).toBe(true);
  });

  it('reminds a Reviewer that ends without a verdict once, then drops the request without counting a round', async () => {
    await commitPolicy([{ id: 'unit', run: node('process.exit(0)') }]);
    const { leadId, missionId } = await issuePr('feature');
    await tool(leadId, missionId, 'lead', 'finish_mission', report);
    await vi.waitFor(() => expect(reviewerOf(missionId)).toBeDefined());
    const reviewer = reviewerOf(missionId)!;
    await vi.waitFor(() => expect(sent(reviewer.id)).toHaveLength(1));
    runtimeOf(reviewer.id).finish();
    await vi.waitFor(() => expect(sent(reviewer.id)).toHaveLength(2));
    expect(sent(reviewer.id)[1]).toMatch(/without a verdict. Call submit_review/);
    runtimeOf(reviewer.id).finish();
    await vi.waitFor(() => expect(sent(leadId)).toHaveLength(2));
    expect(sent(leadId)[1]).toMatch(/The Reviewer ended its turn twice without submit_review/);
    expect(service.get(leadId)).toMatchObject({ stage: 'working', review: { status: 'abandoned', changesRounds: 0 } });
    expect(manager.get(reviewer.id)!.mission?.builderState).toBe('failed');
  });

  it('after three rounds asking for changes, refuses to finish until the user replies', async () => {
    await commitPolicy([{ id: 'unit', run: node('process.exit(0)') }]);
    const { leadId, missionId } = await issuePr();
    for (let round = 1; round <= 3; round++) {
      await commitInLead(leadId, `src/try${round}.ts`, `${round}\n`);
      expect((await tool(leadId, missionId, 'lead', 'finish_mission', report)).text).toMatch(/^Review requested/);
      await vi.waitFor(() => expect(reviewerOf(missionId)).toBeDefined());
      const reviewer = reviewerOf(missionId)!;
      await vi.waitFor(() => expect(sent(reviewer.id)).toHaveLength(round));
      expect((await review(reviewer.id, missionId, 'changes', [{ severity: 'blocking', issue: `Still wrong ${round}` }])).isError).toBeFalsy();
      await vi.waitFor(() => expect(sent(leadId)).toHaveLength(round + 1));
      runtimeOf(leadId).finish();
      runtimeOf(reviewer.id).finish();
    }
    expect(sent(leadId).at(-1)).toMatch(/That is the 3th round|ask the user how to proceed/);
    expect(service.get(leadId)!.state).toBe('waiting_user');
    expect((await tool(leadId, missionId, 'lead', 'finish_mission', report)).text).toMatch(/asked for changes 3 times. Ask the user/);
    // The user answers the Lead; the block lifts.
    await manager.send(leadId, { text: 'Ship it without the edge case' });
    await vi.waitFor(() => expect(service.get(leadId)!.review).toMatchObject({ changesRounds: 0 }));
    runtimeOf(leadId).finish();
    expect((await tool(leadId, missionId, 'lead', 'finish_mission', report)).text).toMatch(/^Review requested/);
  });

  it('ends an investigation with its findings and no PR, and refuses one that committed code', async () => {
    const { leadId, missionId } = await issuePr('investigate');
    await commitInLead(leadId, 'src/hack.ts', 'x\n');
    expect((await tool(leadId, missionId, 'lead', 'finish_mission', report)).text).toMatch(/An investigation changes no code, but the mission branch has 1 commit/);
    await git(['reset', '-q', '--hard', 'HEAD~1'], manager.get(leadId)!.cwd);
    const done = await tool(leadId, missionId, 'lead', 'finish_mission', report);
    expect(done.text).toMatch(/^The investigation is finished/);
    expect(await record(leadId)).toMatchObject({ state: 'done_local', stage: 'published' });
    expect(reviewerOf(missionId)).toBeUndefined();
  });

  /** An Issue→PR mission whose draft PR waits on CI, as left by an earlier run of the app (no remote here). */
  async function waitingOnCi(): Promise<{ leadId: string; missionId: string; head: string; url: string }> {
    await commitPolicy([{ id: 'unit', run: node('process.exit(0)') }]);
    const { leadId, missionId } = await issuePr();
    const head = await git(['rev-parse', 'HEAD'], manager.get(leadId)!.cwd);
    const url = 'https://github.com/acme/app/pull/7';
    service.dispose();
    await manager.stopAll();
    await manager.flushPendingPersists();
    const saved = await record(leadId);
    await fs.writeFile(path.join(store.sessionDir(leadId), 'mission.json'), JSON.stringify({
      ...saved, state: 'pr_open', stage: 'ci', pr: { url, number: 7, draft: true, lastPushedSha: head }, ci: { since: Date.now(), sha: head }
    }));
    return { leadId, missionId, head, url };
  }

  async function restartApp(): Promise<void> {
    const reloaded = new SessionStore(userData);
    await reloaded.load();
    runtimes = [];
    ({ mgr: manager, svc: service } = boot(reloaded));
    store = reloaded;
    await assignments.load();
    await service.recover();
  }

  const ci = (head: string, list: { name: string; bucket: 'pass' | 'fail' | 'pending'; required?: boolean; link?: string }[], over: Partial<{ draft: boolean; state: 'OPEN' | 'MERGED' }> = {}) =>
    ({ ok: true as const, head, draft: true, state: 'OPEN' as const, checks: list.map((c) => ({ required: false, ...c })), ...over });

  it('picks up a draft PR’s CI wait after a restart and marks the PR ready once the required checks pass', async () => {
    const { leadId, missionId, head, url } = await waitingOnCi();
    ciPort.read
      .mockResolvedValueOnce({ ok: false, error: 'HTTP 502' })
      .mockResolvedValueOnce(ci(head, [{ name: 'unit', bucket: 'pending', required: true }, { name: 'docs', bucket: 'fail' }]))
      .mockResolvedValue(ci(head, [{ name: 'unit', bucket: 'pass', required: true }, { name: 'docs', bucket: 'fail' }]));
    await restartApp();
    await vi.waitFor(() => expect(service.get(leadId)!.stage).toBe('ready'));
    expect(ciPort.markReady).toHaveBeenCalledTimes(1);
    expect(ciPort.markReady).toHaveBeenCalledWith(manager.get(leadId)!.cwd, url);
    const saved = await record(leadId);
    expect(saved.pr).toMatchObject({ url, draft: false });
    expect(saved.ci).toBeUndefined();
    // The Lead hears about it at its next idle boundary.
    await vi.waitFor(() => expect(sent(leadId).some((t) => /CI passed on [0-9a-f]{9} \(unit\), so the PR is marked ready/.test(t))).toBe(true));
    await assignments.idle();
    expect(assignments.forMission(missionId)).toMatchObject({ stage: 'ready' });
    // No more readings once it is ready.
    const reads = ciPort.read.mock.calls.length;
    await settle(200);
    expect(ciPort.read.mock.calls.length).toBe(reads);
  });

  it('counts an Assignment waiting on CI as running, not as needing the owner', async () => {
    const { missionId, head } = await waitingOnCi();
    ciPort.read.mockResolvedValue(ci(head, [{ name: 'unit', bucket: 'pending', required: true }]));
    await restartApp();
    await assignments.idle();
    expect(assignments.forMission(missionId)).toMatchObject({ status: 'pr_open', stage: 'ci', queue: 'running' });
  });

  it('hands a CI failure back to the Lead and stops watching; the PR stays a draft', async () => {
    const { leadId, head } = await waitingOnCi();
    ciPort.read.mockResolvedValue(ci(head, [{ name: 'unit', bucket: 'fail', required: true, link: 'https://ci.example/run/9' }]));
    await restartApp();
    await vi.waitFor(() => expect(service.get(leadId)!.stage).toBe('working'));
    expect(ciPort.markReady).not.toHaveBeenCalled();
    expect((await record(leadId)).pr).toMatchObject({ draft: true });
    await vi.waitFor(() => expect(sent(leadId).some((t) => /CI failed on [0-9a-f]{9}[\s\S]*- unit: failed \(https:\/\/ci\.example\/run\/9\)[\s\S]*finish_mission again/.test(t))).toBe(true));
  });

  it('stops when the PR has a commit the mission did not push, without marking it ready', async () => {
    const { leadId } = await waitingOnCi();
    ciPort.read.mockResolvedValue(ci('c'.repeat(40), [{ name: 'unit', bucket: 'pass', required: true }]));
    await restartApp();
    await vi.waitFor(() => expect(service.get(leadId)!.stage).toBe('working'));
    expect(ciPort.markReady).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(sent(leadId).some((t) => /a commit the mission did not push \(ccccccccc\)/.test(t))).toBe(true));
  });

  it('gives up after the time limit and says so, leaving the draft as it is', async () => {
    const { leadId, head } = await waitingOnCi();
    const saved = await record(leadId);
    await fs.writeFile(path.join(store.sessionDir(leadId), 'mission.json'), JSON.stringify({ ...saved, ci: { since: Date.now() - 700_000, sha: head } }));
    ciPort.read.mockResolvedValue(ci(head, [{ name: 'unit', bucket: 'pending', required: true }]));
    await restartApp();
    await vi.waitFor(async () => expect((await record(leadId)).ci?.timedOut).toBe(true));
    expect(service.get(leadId)!.stage).toBe('ci');
    const reads = ciPort.read.mock.calls.length;
    await settle(200);
    expect(ciPort.read.mock.calls.length).toBe(reads);
    expect(ciPort.markReady).not.toHaveBeenCalled();
  });

  it('drops a review cut short by a restart, so the next finish asks again', async () => {
    await commitPolicy([{ id: 'unit', run: node('process.exit(0)') }]);
    const { leadId, missionId } = await issuePr();
    await tool(leadId, missionId, 'lead', 'finish_mission', report);
    await vi.waitFor(() => expect(reviewerOf(missionId)).toBeDefined());
    service.dispose();
    await manager.stopAll();
    await manager.flushPendingPersists();
    const reloaded = new SessionStore(userData);
    await reloaded.load();
    runtimes = [];
    ({ mgr: manager, svc: service } = boot(reloaded));
    store = reloaded;
    await service.recover();
    expect(service.get(leadId)).toMatchObject({ state: 'interrupted', stage: 'working', review: { status: 'abandoned' } });
    await service.resume(leadId);
    runtimeOf(leadId).finish();
    expect((await tool(leadId, missionId, 'lead', 'finish_mission', report)).text).toMatch(/^Review requested/);
  });
});

describe('finishing without a remote', () => {
  it('ends on the local branch with the report, reported to the Lead once it is idle', async () => {
    const { leadId, missionId } = await idleLead();
    const result = await tool(leadId, missionId, 'lead', 'finish_mission', { task: 'Add a rate limiter', done: ['Limiter'], decisions: [], files: ['src/limit.ts'], verification: ['npm test: pass'] });
    expect(result.isError).toBeFalsy();
    expect(result.text).toMatch(/^Finishing/);
    await vi.waitFor(() => expect(service.get(leadId)!.state).toBe('done_local'));
    await vi.waitFor(() => expect(sent(leadId)).toHaveLength(2));
    expect(sent(leadId)[1]).toMatch(/No PR was opened: There is no origin remote/);
    expect((await record(leadId)).report).toContain('## Task');
    expect(existsSync(manager.get(leadId)!.cwd)).toBe(true);
  });
});
