/**
 * Who may call what, checked through the two real entry points: the handler ipc.ts registers with
 * Electron (which window, frame and page sent the call) and the registry's `invoke` in handlers.ts
 * (the caller's role). Only the handler bodies are replaced, so an allowed call answers `ran`.
 *
 * The tables below are written out by hand on purpose. Production has one list of owner operations;
 * a mistake in it must fail here, so never build these from that list. See VocsCode issues 751 and 849.
 */
/// <reference types="vite/client" />
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: { sender: unknown; senderFrame: unknown }, req: unknown) => unknown;
const { listeners, ran, stubbed } = vi.hoisted(() => {
  const ran = vi.fn((_channel: string) => 'ran');
  type Context = { handle: (channel: string, run: () => unknown) => void };
  /** Keeps every real registration and swaps the body, so nothing on this computer is touched. */
  const stubbed = async (load: () => Promise<unknown>) => Object.fromEntries(Object.entries((await load()) as Record<string, unknown>).map(([name, value]) => [
    name,
    typeof value === 'function' && name.startsWith('register')
      ? (ctx: Context, ...rest: unknown[]) => value({ ...ctx, handle: (channel: string) => ctx.handle(channel, () => ran(channel)) }, ...rest)
      : value
  ]));
  return { listeners: new Map<string, Listener>(), ran, stubbed };
});
vi.mock('electron', () => ({ app: {}, BrowserWindow: {}, dialog: {}, shell: {}, ipcMain: { handle: (channel: string, fn: Listener) => listeners.set(channel, fn) } }));
vi.mock('../src/main/handlers/account-remote', stubbed);
vi.mock('../src/main/handlers/app', stubbed);
vi.mock('../src/main/handlers/bots', stubbed);
vi.mock('../src/main/handlers/git-fs', stubbed);
vi.mock('../src/main/handlers/harnesses', stubbed);
vi.mock('../src/main/handlers/knowledge-terminal', stubbed);
vi.mock('../src/main/handlers/mcp-cua', stubbed);
vi.mock('../src/main/handlers/sessions', stubbed);
vi.mock('../src/main/handlers/settings-providers', stubbed);
vi.mock('../src/main/handlers/shared-skills', stubbed);

import { registerRoutineHandlers } from '../src/main/handlers/routines';
import type { HandlerRegistry } from '../src/main/handlers';
import { registerIpc, type IpcDeps } from '../src/main/ipc';
import { agentChannels } from '../src/shared/agent-manifest';
import { KEEP_AWAKE_CHANNEL } from '../src/shared/keep-awake';
import { ROUTINES_CHANNEL } from '../src/shared/routines';

/**
 * The topic files. Only their text is read; the glob import is what makes `vitest --changed` select
 * this test when one changes. Keep it in a variable: Vite drops the imports from `Object.keys(import.meta.glob(…))`.
 */
const TOPICS = import.meta.glob('../src/shared/ipc/*.ts');
const CONTRACT_FILES = Object.keys(TOPICS).map((file) => path.posix.join('tests', file));

/** Every request channel in the typed IPC contract: what `IpcContract` extends, and anything it adds itself. */
function contractChannels(): string[] {
  const interfaces = (file: string) =>
    ts.createSourceFile(file, fs.readFileSync(path.join(process.cwd(), file), 'utf8'), ts.ScriptTarget.Latest, true).statements.filter(ts.isInterfaceDeclaration);
  const parents = (node: ts.InterfaceDeclaration) => (node.heritageClauses ?? []).flatMap((clause) => clause.types.map((type) => type.getText()));
  const root = interfaces('src/shared/ipc.ts').filter((node) => node.name.text === 'IpcContract');
  expect(root).toHaveLength(1);
  const topics = CONTRACT_FILES.flatMap((file) => {
    const contracts = interfaces(file).filter((node) => node.name.text.endsWith('Contract'));
    expect(contracts, file).toHaveLength(1);
    expect(contracts.flatMap(parents), file).toEqual([]);
    return contracts;
  });
  // A topic file nobody extends, or a parent that is not a topic file, would hide channels from this test.
  expect(topics.map((node) => node.name.text).sort()).toEqual(root.flatMap(parents).sort());
  return [...root, ...topics].flatMap((contract) => contract.members.map((member) => {
    if (!ts.isPropertySignature(member) || !ts.isStringLiteral(member.name)) {
      throw new Error(`Unhandled IpcContract channel declaration: ${member.getText()}`);
    }
    return member.name.text;
  })).sort();
}

/**
 * What the sending frame must be. `main`: the desktop window's main frame. `attached`: that frame,
 * still attached. `page`: that frame, attached and showing the exact trusted page. `local` and
 * `local-enable`: as `page` with their own message, and `local-enable` also waits for the page to load.
 */
type FrameRule = 'main' | 'attached' | 'page' | 'local' | 'local-enable';
interface Owned { family: string; match: RegExp; frame: FrameRule; role: string; sender?: string }

const LOCAL_PAGE = 'Local discovery requires the trusted desktop page.';
const CONTROL = 'External control grants require the local desktop owner.';
const OWNED: Owned[] = [
  { family: 'PR merge', match: /^git:merge(Card|Preview|PullRequest)$/, frame: 'page', role: 'PR merges require the local desktop owner.', sender: 'PR merging requires the local desktop owner in the trusted desktop page.' },
  { family: 'bots', match: /^bots:/, frame: 'page', role: 'Vocs Bots requires the local desktop owner.', sender: 'Vocs Bots requires the local desktop owner in the trusted desktop page.' },
  { family: 'shared skills', match: /^sharedSkills:/, frame: 'page', role: 'Shared skills require the local desktop owner.', sender: 'Shared skills require the local desktop owner in the trusted desktop page.' },
  { family: 'connectors', match: /^connectors:/, frame: 'page', role: 'Connector setup requires the local desktop owner.' },
  { family: 'intelligence', match: /^intelligence:/, frame: 'main', role: 'Intelligence settings and memory management require the local desktop owner.' },
  { family: 'Vocs account', match: /^vocsAccount:/, frame: 'main', role: 'Vocs account sign-in requires the local desktop owner.' },
  { family: 'housekeep', match: /^housekeep:/, frame: 'main', role: 'Housekeep requires the local desktop owner.' },
  { family: 'skill pack', match: /^skillPack:/, frame: 'main', role: 'Playbook skill sync requires the local desktop owner.' },
  { family: 'agent sign-in', match: /^harness:login$/, frame: 'main', role: 'Harness sign-in requires the local desktop owner.' },
  { family: 'subscriptions', match: /^subscriptions:/, frame: 'attached', role: 'Subscription usage requires the local desktop owner.' },
  { family: 'workspace text', match: /^fs:writeText$/, frame: 'main', role: 'Saving workspace text requires the local desktop owner.' },
  { family: 'diagnostics export', match: /^app:exportDiagnostics$/, frame: 'attached', role: 'Exporting diagnostics requires the local desktop owner.' },
  { family: 'desktop focus', match: /^desktop:set(Focus|Visible)$/, frame: 'main', role: 'Updating desktop focus requires the local desktop owner.' },
  { family: 'closing', match: /^closing:/, frame: 'main', role: 'Closing Vocs Code requires the local desktop owner.' },
  { family: 'PR analytics', match: /^analytics:refreshPullRequests$/, frame: 'main', role: 'PR analytics refresh requires the local desktop owner.' },
  { family: 'Pi commands', match: /^pi:firstPromptCommands$/, frame: 'main', role: 'Local Pi command discovery requires the local desktop owner.' },
  { family: 'control grants', match: /^control:(?!local:)/, frame: 'main', role: CONTROL },
  { family: 'local control', match: /^control:local:(?!enable$)/, frame: 'local', role: CONTROL },
  { family: 'local control enable', match: /^control:local:enable$/, frame: 'local-enable', role: CONTROL }
];

const PAGE = 'http://localhost:5173/index.html';
const mainFrame = { url: PAGE, detached: false };
const contents = { mainFrame, isLoadingMainFrame: vi.fn(() => false) };
const owner = { sender: contents as unknown, senderFrame: mainFrame as unknown };
let windowOpen = true;
let trustedPage: string | undefined = PAGE;
let registry: HandlerRegistry;
const keepAwake = { enabled: () => true, set: () => true };
const routines = { list: vi.fn(async () => []), listAll: vi.fn(async () => []), pause: vi.fn(), resume: vi.fn(), remove: vi.fn(), subscribe: () => () => undefined };

const PAGE_RULES: FrameRule[] = ['page', 'local', 'local-enable'];
/** Every sender the Electron entry point can see, and the frame rules that refuse it. */
const SENDERS: Array<{ name: string; event?: Partial<typeof owner>; arrange?: () => void; refusedBy: FrameRule[] | 'all'; desktopOnly: 'ran' | 'refused' }> = [
  { name: 'the desktop main frame', refusedBy: [], desktopOnly: 'ran' },
  { name: 'the desktop main frame at a fragment', arrange: () => { mainFrame.url = `${PAGE}#settings`; }, refusedBy: [], desktopOnly: 'ran' },
  { name: 'another window', event: { sender: { mainFrame } }, refusedBy: 'all', desktopOnly: 'refused' },
  { name: 'a subframe', event: { senderFrame: { url: PAGE, detached: false } }, refusedBy: 'all', desktopOnly: 'refused' },
  { name: 'a frame that is gone', event: { senderFrame: null }, refusedBy: 'all', desktopOnly: 'refused' },
  { name: 'no desktop window', arrange: () => { windowOpen = false; }, refusedBy: 'all', desktopOnly: 'refused' },
  { name: 'a detached main frame', arrange: () => { mainFrame.detached = true; }, refusedBy: ['attached', ...PAGE_RULES], desktopOnly: 'ran' },
  { name: 'the same page with a query', arrange: () => { mainFrame.url = `${PAGE}?other`; }, refusedBy: PAGE_RULES, desktopOnly: 'ran' },
  { name: 'another localhost port', arrange: () => { mainFrame.url = 'http://localhost:5174/index.html'; }, refusedBy: PAGE_RULES, desktopOnly: 'ran' },
  { name: 'no trusted page configured', arrange: () => { trustedPage = undefined; }, refusedBy: PAGE_RULES, desktopOnly: 'ran' },
  { name: 'a page still loading', arrange: () => { contents.isLoadingMainFrame.mockReturnValue(true); }, refusedBy: ['local-enable'], desktopOnly: 'ran' }
];
/** Every role the registry can see. A paired browser or any other caller that names no role is a `user`. */
const ROLES = [
  { name: 'desktop', actor: 'desktop', allowed: true },
  { name: 'agent tool', actor: 'agent', allowed: false },
  { name: 'user', actor: 'user', allowed: false },
  { name: 'caller without a role', actor: undefined, allowed: false }
] as const;

const outcome = async (call: () => unknown): Promise<unknown> => {
  try {
    return await call();
  } catch (error) {
    return (error as Error).message;
  }
};
const send = (channel: string, req: unknown, event: Partial<typeof owner> = {}) => outcome(() => listeners.get(channel)!({ ...owner, ...event }, req));
const register = () => {
  listeners.clear();
  registry = registerIpc({
    log: vi.fn(), keepAwake, remote: {}, control: {}, localControl: {}, localControlDocument: trustedPage,
    sessions: { get: () => ({ id: 's1' }), list: () => [] },
    getWindow: () => (windowOpen ? { webContents: contents } : null)
  } as unknown as IpcDeps);
  registerRoutineHandlers({ handle: (channel, fn) => listeners.set(channel, fn), removeHandler: vi.fn() }, routines, () => (windowOpen ? contents : undefined), vi.fn());
};

beforeEach(() => {
  windowOpen = true;
  trustedPage = PAGE;
  Object.assign(mainFrame, { url: PAGE, detached: false });
  contents.isLoadingMainFrame.mockReset().mockReturnValue(false);
  ran.mockClear();
  register();
});

const channels = contractChannels();
const owned = channels.flatMap((channel) => OWNED.filter(({ match }) => match.test(channel)).map((rule) => ({ channel, rule })));
const open = channels.filter((channel) => !OWNED.some(({ match }) => match.test(channel)));

describe('desktop owner operations', () => {
  it('registers the whole contract, and each channel falls in at most one owner family', () => {
    expect(registry.channels().sort()).toEqual(channels);
    expect([...listeners.keys()].sort()).toEqual([...channels, KEEP_AWAKE_CHANNEL, ROUTINES_CHANNEL].sort());
    expect(OWNED.filter(({ match }) => !channels.some((channel) => match.test(channel)))).toEqual([]);
    expect(new Set(owned.map(({ channel }) => channel)).size).toBe(owned.length);
    // Neighbours of owner operations that stay open to other callers.
    expect(open).toEqual(expect.arrayContaining(['settings:update', 'harness:setup', 'harness:install', 'analytics:summary', 'fs:read', 'git:merge', 'desktop:focus', 'pi:setup', 'app:doctor']));
  });

  it.each(SENDERS)('from $name: checks the sender before anything runs', async ({ event, arrange, refusedBy }) => {
    arrange?.();
    register();
    const expected: Record<string, unknown> = {};
    const actual: Record<string, unknown> = {};
    for (const { channel, rule } of owned) {
      const refused = refusedBy === 'all' || refusedBy.includes(rule.frame);
      const local = refusedBy !== 'all' && rule.frame.startsWith('local');
      expected[channel] = refused ? (local ? LOCAL_PAGE : rule.sender ?? rule.role) : 'ran';
      actual[channel] = await send(channel, { actor: 'desktop' }, event);
    }
    for (const channel of open) {
      expected[channel] = 'ran';
      actual[channel] = await send(channel, { actor: 'desktop' }, event);
    }
    expect(actual).toEqual(expected);
    expect(ran.mock.calls.map(([channel]) => channel).sort()).toEqual(channels.filter((channel) => expected[channel] === 'ran'));
  });

  it.each(ROLES)('as $name: checks the role before anything runs', async ({ actor, allowed }) => {
    const expected: Record<string, unknown> = Object.fromEntries(channels.map((channel) => [channel, 'ran']));
    if (!allowed) for (const { channel, rule } of owned) expected[channel] = rule.role;
    const actual: Record<string, unknown> = {};
    for (const channel of channels) actual[channel] = await outcome(() => registry.invoke(channel, { actor: 'desktop' }, actor));
    expect(actual).toEqual(expected);
    expect(ran.mock.calls.map(([channel]) => channel).sort()).toEqual(channels.filter((channel) => expected[channel] === 'ran'));
  });

  it.each([
    { channel: 'settings:update', req: { intelligence: { personalMemory: true } }, ownerOnly: true },
    { channel: 'settings:update', req: { theme: 'dark', intelligence: { gateway: false } }, ownerOnly: true },
    { channel: 'settings:update', req: { intelligence: undefined }, ownerOnly: true },
    { channel: 'settings:update', req: Object.create({ intelligence: {} }) as unknown, ownerOnly: true },
    { channel: 'settings:update', req: { theme: 'dark' }, ownerOnly: false },
    { channel: 'settings:update', req: { nested: { intelligence: {} } }, ownerOnly: false },
    { channel: 'settings:update', req: 'intelligence', ownerOnly: false },
    { channel: 'settings:update', req: null, ownerOnly: false },
    { channel: 'settings:update', req: undefined, ownerOnly: false },
    { channel: 'sessions:create', req: { intelligence: {} }, ownerOnly: false }
  ])('decides on the request: $channel $req', async ({ channel, req, ownerOnly }) => {
    const refusal = ownerOnly ? 'Intelligence settings and memory management require the local desktop owner.' : 'ran';
    expect(await send(channel, req)).toBe('ran');
    expect(await send(channel, req, { sender: {} })).toBe(refusal);
    expect(await send(channel, req, { senderFrame: {} })).toBe(refusal);
    expect(await outcome(() => registry.invoke(channel, req, 'desktop'))).toBe('ran');
    for (const actor of ['agent', 'user', undefined] as const) expect(await outcome(() => registry.invoke(channel, req, actor))).toBe(refusal);
  });

  it('refuses an owner family before looking the channel up, and never matches a lookalike', async () => {
    for (const channel of ['bots:later', 'control:later', 'closing:later', 'intelligence:later']) {
      expect(await outcome(() => registry.invoke(channel, undefined, 'user'))).toMatch(/local desktop owner/);
      expect(await outcome(() => registry.invoke(channel, undefined, 'desktop'))).toBe(`Unknown channel: ${channel}`);
    }
    for (const channel of ['bots', 'Bots:snapshot', 'harness:loginX', 'git:mergeOther', 'desktop:setOther']) {
      expect(await outcome(() => registry.invoke(channel, undefined, 'user'))).toBe(`Unknown channel: ${channel}`);
    }
  });

  it('keeps the agent tools an explicit list, not whatever the owner list leaves out', () => {
    expect(agentChannels().sort()).toEqual([
      'git:branchesOverview', 'git:deleteBranch', 'git:summary', 'harness:availability', 'harness:models', 'mcp:import', 'mcp:inspect', 'mcp:project',
      'mcp:project:save', 'mcp:stores', 'sessions:create', 'sessions:list', 'sessions:rename', 'settings:get'
    ]);
  });
});

describe('desktop-only channels', () => {
  const DESKTOP_ONLY = [
    { channel: KEEP_AWAKE_CHANNEL, req: { id: 's1' }, answer: true, refusal: 'Keep computer awake requires the local desktop owner.' },
    { channel: ROUTINES_CHANNEL, req: { action: 'listAll' }, answer: [], refusal: 'Routine requests require the desktop owner frame.' }
  ];

  it.each(SENDERS)('from $name: $desktopOnly', async ({ event, arrange, desktopOnly }) => {
    arrange?.();
    register();
    for (const { channel, req, answer, refusal } of DESKTOP_ONLY) expect(await send(channel, req, event)).toEqual(desktopOnly === 'ran' ? answer : refusal);
  });

  it('are out of reach for agent tools and remote callers, whatever role they name', async () => {
    for (const { channel, req } of DESKTOP_ONLY) {
      expect(registry.channels()).not.toContain(channel);
      expect(agentChannels()).not.toContain(channel);
      for (const { actor } of ROLES) expect(await outcome(() => registry.invoke(channel, req, actor))).toBe(`Unknown channel: ${channel}`);
    }
  });
});
