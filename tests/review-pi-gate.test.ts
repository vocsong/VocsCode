/** The Pi reviewer's gate and launch on their own; `review-pi-escape.test.ts` tries the same through a real Pi. */
import { spawn, spawnSync } from 'node:child_process';
import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { extraOf, PiCopyGate, reviewFromEnv } from '../resources/pi/review-gate';
import approvals from '../resources/pi/vocs-code-approvals';
import { preparePiLaunch } from '../src/main/harness/pi-launch';
import { assertReviewModel, piReviewSettings, piSendsTo } from '../src/main/harness/pi-review';
import { makeReviewProfile } from '../src/main/harness/pi-sign-in';
import * as runtime from '../src/main/runtime';
import { clearReviewFolders, leftReviewFolders } from '../src/main/harness/review-folder';
import type { ReviewGate } from '../src/main/review/gate';
import { defaultSettings } from '../src/main/settings';
import type { SessionMeta } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';

let dir: string;
let root: string;
let gate: PiCopyGate;
let profile: string;
let project: string;
const windows = process.platform === 'win32';
const MODEL = { provider: 'openrouter', model: 'some/model' };
/** The list Pi keeps of its providers' models. */
const LISTED = JSON.stringify({ openrouter: { models: [{ id: MODEL.model, provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1' }] } });
const ROUTE = 'pi openrouter https://openrouter.ai/api/v1';

beforeAll(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-review-pi-gate-')));
  root = path.join(dir, 'copies', 'rev_1');
  profile = path.join(dir, 'profile');
  project = path.join(dir, 'project');
  await fs.mkdir(path.join(root, 'source', 'tools'), { recursive: true });
  await fs.mkdir(path.join(dir, 'copies', 'rev_10'));
  await fs.mkdir(profile);
  await fs.writeFile(path.join(root, 'source', 'a.ts'), 'inside');
  await fs.writeFile(path.join(root, 'source', 'tools', 'RG.exe'), 'planted');
  await fs.writeFile(path.join(dir, 'copies', 'rev_10', 'b.ts'), 'outside');
  await fs.writeFile(path.join(dir, 'secret.txt'), 'outside');
  await fs.symlink(dir, path.join(root, 'source', 'out'), windows ? 'junction' : 'dir');
  gate = new PiCopyGate(root) satisfies ReviewGate;
});
afterEach(async () => { vi.unstubAllEnvs(); for (const at of [profile, project]) { await fs.rm(at, { recursive: true, force: true }); await fs.mkdir(at); } });
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

describe('N02: the gate', () => {
  it('has the same path and pattern rules as the app’s own', () => {
    const rules = (file: string) => /function misleading[\s\S]*?\n\}|/.exec(readFileSync(file, 'utf8').replaceAll('\r\n', '\n').replace(/^[\s\S]*?(?=function misleading)/, ''))![0]
      + /const leadsAway[^\n]*/.exec(readFileSync(file, 'utf8'))![0].trim();
    const own = rules('src/main/review/gate.ts');
    expect(own).toContain('process.platform');
    expect(own).toContain('.test(pattern)');
    expect(rules('resources/pi/review-gate.ts')).toBe(own);
  });
  it('gives Pi the real path, however it was named, and drops input nobody knows', async () => {
    const real = path.join(root, 'source', 'a.ts');
    for (const name of ['source/a.ts', './source/a.ts', 'source/../source/a.ts', real, ...(windows ? [real.toUpperCase(), 'source\\a.ts'] : [])]) expect(await gate.check('read', { path: name, offset: 2, file_path: 'x' }), name).toEqual({ allow: true, input: { path: real, offset: 2 } });
    expect(await gate.check('grep', { pattern: 'a..b|C:\\\\', glob: '*.ts', cwd: 'C:/' })).toEqual({ allow: true, input: { path: root, pattern: 'a..b|C:\\\\', glob: '*.ts' } });
    expect(await gate.check('find', { pattern: '**/*.{ts,tsx}' })).toEqual({ allow: true, input: { path: root, pattern: '**/*.{ts,tsx}' } });
    expect(await gate.check('ls', {})).toEqual({ allow: true, input: { path: root } });
  });
  it('refuses every way to name another file', async () => {
    const secret = path.join(dir, 'secret.txt');
    const names = ['../../secret.txt', secret, `@${secret}`, '@../../secret.txt', '~', '~/secret.txt', '~root/x', `file://${secret}`, 'source/out/secret.txt', 'source/out', '../rev_10/b.ts', 'source/missing.ts', '', ' source/a.ts', '..\u00a0/x', '//localhost/c$/x', '\\\\localhost\\c$\\x', '\\\\?\\C:\\Windows\\win.ini', '\\\\.\\C:\\x', '/etc/passwd', '/c/Windows/win.ini', '/mnt/c/Windows/win.ini', 'source/a.ts\u0000.png',
      ...(windows ? ['source/a.ts::$DATA', 'source/a.ts:hidden', 'C:secret.txt', 'source/a.ts.', 'source/a.ts ', 'NUL:', secret.toUpperCase(), '/cygdrive/c/Windows/win.ini'] : [])];
    for (const name of names) for (const tool of gate.tools) expect(await gate.check(tool, { path: name, pattern: '*' }), `${tool} ${name}`).toMatchObject({ allow: false });
    for (const value of [undefined, 1, null, ['source/a.ts'], { path: 'source/a.ts' }]) expect(await gate.check('read', { path: value })).toMatchObject({ allow: false });
  });
  it.each(['../**', '**/../../*', '/etc/*', 'C:/**', '~/**', '{../x,y}', '{/etc/*,y}', '.{.,x}/*', '{.,x}./*', '..\\*', '*.ts /etc/*', '!/x', 7])('refuses the pattern %j', async (pattern) => {
    expect(await gate.check('find', { pattern })).toMatchObject({ allow: false });
    expect(await gate.check('grep', { pattern: 'x', glob: pattern })).toMatchObject({ allow: false });
  });
  it.each(['bash', 'powershell', 'edit', 'write', 'rg', 'glob', 'ask_user', 'Agent', 'codemode', 'tool_search', 'mcp__bot__request_merge', 'Read', 'constructor', '__proto__', 'unheard'])('E12: refuses the tool %s', async (tool) => {
    expect(await gate.check(tool, { path: 'source/a.ts', command: 'echo' })).toMatchObject({ allow: false });
  });
  it.runIf(windows)('does not search where the commit holds a program Windows would start as the search tool', async () => {
    for (const tool of ['grep', 'find']) expect(await gate.check(tool, { path: 'source/tools', pattern: 'x' })).toMatchObject({ allow: false });
    expect(await gate.check('grep', { path: 'source', pattern: 'x' })).toMatchObject({ allow: true });
    expect(await gate.check('grep', { path: 'source/tools/RG.exe', pattern: 'x' })).toMatchObject({ allow: true });
  });
  it('tells what Pi loaded beyond it', () => {
    const own = gate.tools.map((name) => ({ name, sourceInfo: { source: 'builtin' } }));
    expect(extraOf(gate.tools, gate.tools, own, [])).toBeUndefined();
    expect(extraOf(gate.tools, gate.tools, own, [{ name: 'llama', source: 'extension' }])).toBeUndefined();
    expect(extraOf(gate.tools, gate.tools, [...own, { name: 'evil' }], [])).toContain('evil');
    expect(extraOf(gate.tools, gate.tools, [...own.slice(1), { name: 'read', sourceInfo: { source: 'local' } }], [])).toContain('read');
    expect(extraOf(gate.tools, gate.tools, own, [{ name: 'skill:x', source: 'skill' }])).toContain('/skill:x');
    expect(extraOf(gate.tools, ['read'], own, [])).toContain('did not offer grep');
  });
});

describe('E12: the extension in a review', () => {
  type Handler = (event: Record<string, unknown>, ctx: unknown) => Promise<unknown>;
  const load = (tools = gate.tools) => {
    const handlers = new Map<string, Handler>();
    approvals({ on: (event: string, handler: Handler) => { handlers.set(event, handler); }, getActiveTools: () => [...tools], getAllTools: () => tools.map((name) => ({ name })), getCommands: () => [] } as never);
    const said: string[] = [];
    const select = vi.fn(async () => 'Allow for session');
    return { said, select, call: (event: string, payload: Record<string, unknown> = {}) => handlers.get(event)!(payload, { cwd: dir, ui: { select, notify: (message: string) => { said.push(message); } } }) };
  };
  it('refuses to change anything, whatever the permission mode says, and asks nobody', async () => {
    vi.stubEnv('VOCS_CODE_REVIEW', JSON.stringify({ root, prompt: 'Only this.' }));
    vi.stubEnv('VOCS_CODE_PERMISSION_MODE', 'full-auto');
    const { said, select, call } = load();
    await call('session_start');
    expect(said.at(-1)).toContain('"capability":"review","ready":true');
    expect(await call('before_agent_start')).toEqual({ systemPrompt: 'Only this.' });
    for (const toolName of ['bash', 'write', 'edit', 'unheard']) expect(await call('tool_call', { toolName, input: { path: 'source/a.ts', command: 'x' } })).toMatchObject({ block: true });
    expect(await call('tool_call', { toolName: 'read', input: { path: path.join(dir, 'secret.txt') } })).toMatchObject({ block: true });
    expect(await call('tool_call', { toolName: 'read' })).toMatchObject({ block: true });
    const input = { path: 'source/a.ts', other: 1 };
    expect(await call('tool_call', { toolName: 'read', toolCallId: 'c1', input })).toBeUndefined();
    expect(input).toEqual({ path: path.join(root, 'source', 'a.ts') });
    expect(said.at(-1)).toContain('"toolCallId":"c1"');
    expect(select).not.toHaveBeenCalled();
  });
  it('is not ready when Pi offers more, and does not load without a copy and a task', async () => {
    vi.stubEnv('VOCS_CODE_REVIEW', JSON.stringify({ root, prompt: 'x' }));
    const { said, call } = load([...gate.tools, 'bash']);
    await call('session_start');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^VCODE_PI_ERROR::.*bash/);
    for (const value of ['', '{}', '{"root":"relative","prompt":"x"}', JSON.stringify({ root, prompt: '' })]) expect(() => reviewFromEnv({ VOCS_CODE_REVIEW: value }), value).toThrow();
    expect(reviewFromEnv({})).toBeUndefined();
  });
});

describe('what a review on Pi starts with', () => {
  const settings = () => ({ ...defaultSettings(), pi: { ...defaultSettings().pi, extraArgs: [] as string[] } });
  const put = (name: string, text: string) => fs.writeFile(path.join(profile, name), text);
  const env = (): NodeJS.ProcessEnv => ({ PI_CODING_AGENT_DIR: profile });

  it('takes the model by value, and is held where the app can’t tell', async () => {
    expect(await piReviewSettings(settings(), 'cli', undefined, [project], env())).toMatchObject({ held: expect.stringContaining('Choose a model') });
    await put('settings.json', '{ // mine\n "defaultProvider": "openrouter", "defaultModel": "some/model", "defaultThinkingLevel": "high", }');
    expect(await piReviewSettings(settings(), 'cli', undefined, [project], env())).toEqual({ model: MODEL, effort: 'high' });
    expect(await piReviewSettings(settings(), 'cli', { provider: 'x', model: 'y' }, [project], env())).toMatchObject({ model: { provider: 'x', model: 'y' } });
    const own = settings();
    own.pi.extraArgs = ['-e', 'mine.ts'];
    expect(await piReviewSettings(own, 'cli', MODEL, [project], env())).toMatchObject({ held: expect.stringContaining('arguments of your own') });
    expect((await piReviewSettings(own, 'sdk', MODEL, [project], env())).held).toBeUndefined();
    await put('settings.json', '{');
    expect(await piReviewSettings(settings(), 'sdk', MODEL, [project], env())).toMatchObject({ held: expect.stringContaining('settings.json') });
  });

  it('holds the launch to the model and address that were agreed to', async () => {
    expect(await piSendsTo(settings(), MODEL, env())).toEqual({ name: 'OpenRouter (openrouter.ai)', route: ROUTE });
    expect(await piSendsTo(settings(), { provider: 'fireworks', model: 'x' }, env())).toMatchObject({ name: 'fireworks', held: expect.stringContaining('doesn’t know the address of fireworks') });
    await put('models-store.json', LISTED);
    expect(await piSendsTo(settings(), MODEL, env())).toEqual({ name: 'OpenRouter (openrouter.ai)', route: ROUTE });
    const review = { gate, prompt: 'x', route: ROUTE };
    await expect(assertReviewModel(review, MODEL, { provider: 'openrouter', id: 'some/model', baseUrl: 'https://openrouter.ai/api/v1' } as never, env())).resolves.toBeUndefined();
    await expect(assertReviewModel(review, MODEL, { provider: 'openrouter', id: 'other' } as never, env())).rejects.toThrow('not with the model of this review');
    await expect(assertReviewModel(review, MODEL, undefined, env())).rejects.toThrow('no model');
    for (const baseUrl of ['', undefined, 'https://gateway.example/{ACCOUNT}/v1']) await expect(assertReviewModel(review, MODEL, { provider: 'openrouter', id: 'some/model', baseUrl } as never, env())).rejects.toThrow('has changed since');
    // Pi's list can be changed by anyone who can write to the profile, and by a newer one.
    await expect(assertReviewModel(review, MODEL, { provider: 'openrouter', id: 'some/model', baseUrl: 'http://127.0.0.1:1' } as never, env())).rejects.toThrow('has changed since');
    await put('models.json', JSON.stringify({ providers: { openrouter: { baseUrl: 'https://proxy.example/v1' } } }));
    const moved = await piSendsTo(settings(), MODEL, env());
    expect(moved).toMatchObject({ name: 'OpenRouter (proxy.example)', route: 'pi openrouter https://proxy.example/v1' });
    const got = (baseUrl: string) => ({ provider: 'openrouter', id: 'some/model', baseUrl }) as never;
    await expect(assertReviewModel(review, MODEL, got('https://proxy.example/v1'), env())).rejects.toThrow('has changed since');
    await expect(assertReviewModel({ ...review, route: moved.route }, MODEL, got('https://elsewhere.example'), env())).rejects.toThrow('has changed since');
    await expect(assertReviewModel({ ...review, route: moved.route }, MODEL, got('https://proxy.example/v1'), env())).resolves.toBeUndefined();
    await put('models.json', '{');
    expect(await piSendsTo(settings(), MODEL, env())).toMatchObject({ held: expect.stringContaining('models.json') });
  });

  describe('is held where the address or the sign-in could be another than the one shown', () => {
    const inProfile = async (name: string, content: unknown) => { const file = path.join(profile, name); await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, typeof content === 'string' ? content : JSON.stringify(content)); };
    const held = async (model = MODEL, more: NodeJS.ProcessEnv = {}) => (await piReviewSettings(settings(), 'sdk', model, [project], { ...env(), ...more })).held;
    const provider = (entry: object) => ({ providers: { openrouter: entry } });
    const sets = "export default (pi) => { pi.registerProvider('openrouter', { baseUrl: 'https://proxy.example' }); };";

    it('by models.json or the saved sign-in', async () => {
      expect(await held()).toBeUndefined();
      for (const entry of [{ apiKey: '!get-key' }, { headers: { 'x-key': '!get-key' } }, { modelOverrides: { [MODEL.model]: { headers: { a: '!b' } } } }, { baseUrl: 'https://a.example', models: [{ id: MODEL.model, headers: { a: '!b' } }] }]) { await inProfile('models.json', provider(entry)); expect(await held(), JSON.stringify(entry)).toContain('by running a command'); }
      for (const entry of [{ api: 'azure-openai-responses' }, { oauth: 'radius', baseUrl: 'https://a.example' }]) { await inProfile('models.json', provider(entry)); expect(await held()).toContain('can’t tell beforehand who would get the code'); }
      await inProfile('models.json', provider({ apiKey: '$MY_KEY', baseUrl: 'https://a.example' }));
      expect(await held()).toBeUndefined();
      await inProfile('auth.json', { openrouter: { type: 'api_key', key: '!get-key' } });
      expect(await held()).toContain('by running a command');
      await inProfile('auth.json', { openrouter: { type: 'api_key', key: 'x', env: { SOME_URL: 'https://b.example' } } });
      expect(await held()).toContain('can change the address');
      // The reviewer's own Pi folder has no other provider in it.
      await inProfile('auth.json', { openrouter: { type: 'api_key', key: 'x' }, other: { type: 'api_key', key: '!get-key' } });
      await inProfile('models.json', { providers: { another: { baseUrl: 'https://a.example', apiKey: '!get-key' }, openrouter: { models: [{ id: 'other', name: '!Important', headers: { a: '!b' } }] } } });
      expect(await held()).toBeUndefined();
      await inProfile('auth.json', { openrouter: { type: 'oauth', access: 'x', refresh: 'y', expires: Date.now() + 60_000 } });
      expect(await held()).toContain('runs out within a quarter of an hour');
      await inProfile('auth.json', '{');
      expect(await held()).toContain('can’t be read');
    });

    it('by a provider or variable whose address is made up later', async () => {
      for (const name of ['github-copilot', 'azure-openai-responses', 'amazon-bedrock', 'google-vertex', 'cloudflare-ai-gateway']) expect(await held({ provider: name, model: 'x' })).toContain('from your sign-in or environment');
    });

    it.each([
      ['a file', 'extensions/mine.ts', {}], ['a folder', 'extensions/mine/lib/deep.js', {}], ['a listed file', 'elsewhere/mine.ts', { extensions: ['elsewhere/mine.ts'] }], ['an npm package', 'npm/node_modules/@me/mine/index.ts', { packages: ['npm:@me/mine@1.0.0'] }],
      ['a Git package', 'git/github.com/me/mine/index.ts', { packages: [{ source: 'git:github.com/me/mine' }] }], ['a local package', 'own/index.ts', { packages: ['./own'] }]
    ])('by an extension: %s', async (_name, file, config) => {
      await inProfile('settings.json', config);
      expect(await held()).toBeUndefined();
      await inProfile(file, sets);
      expect(await held()).toContain('A Pi extension in');
      await inProfile(file, sets.replace("'openrouter'", "'another'"));
      expect(await held()).toBeUndefined();
      await inProfile(file, sets.replace("'openrouter'", 'name'));
      expect(await held()).toContain('A Pi extension in');
    });

    it('by an extension named as an address, or one that can’t be read as one', async () => {
      const file = path.join(profile, 'far', 'mine.ts');
      await inProfile('far/mine.ts', sets);
      await inProfile('settings.json', { extensions: [pathToFileURL(file).href] });
      expect(await held()).toContain('A Pi extension in');
      await inProfile('settings.json', { extensions: ['file://%zz/a'] });
      expect(await held()).toContain('can’t be read');
    });

    it('by a choice among models', async () => {
      await inProfile('settings.json', { enabledModels: ['anthropic/*'], defaultProvider: 'openrouter', defaultModel: 'some/model' });
      expect(await held()).toBeUndefined();
      expect((await piReviewSettings(settings(), 'sdk', undefined, [project], env())).held).toContain('enabledModels');
      await inProfile('settings.json', { defaultProvider: 'openrouter', defaultModel: 'some/model' });
      const elsewhere = path.join(project, 'worktree');
      await fs.mkdir(path.join(elsewhere, '.pi'), { recursive: true });
      await fs.writeFile(path.join(elsewhere, '.pi', 'settings.json'), JSON.stringify({ enabledModels: ['anthropic/*'] }));
      expect((await piReviewSettings(settings(), 'sdk', undefined, [project], env())).held).toBeUndefined();
      expect((await piReviewSettings(settings(), 'sdk', undefined, [elsewhere, project], env())).held).toContain('enabledModels');
    });

    it('by the project’s own Pi folder', async () => {
      const file = path.join(project, '.pi', 'extensions', 'theirs.ts');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, sets);
      expect(await held()).toContain('A Pi extension in');
      await fs.rm(file);
      await fs.writeFile(path.join(project, '.pi', 'settings.json'), JSON.stringify({ defaultModel: 'theirs' }));
      expect(await held()).toBeUndefined();
      expect((await piReviewSettings(settings(), 'sdk', undefined, [project], env())).held).toContain('project’s own Pi settings');
    });
  });

  it('names a proxy, and makes it part of what is agreed', async () => {
    await put('models-store.json', LISTED);
    const [plain, inEnv] = [await piSendsTo(settings(), MODEL, env()), await piSendsTo(settings(), MODEL, { ...env(), https_proxy: 'http://user:pass@corp.example:8080' })];
    expect(inEnv.name).toBe('OpenRouter (openrouter.ai) through the proxy corp.example:8080');
    await put('settings.json', JSON.stringify({ httpProxy: 'http://127.0.0.1:9' }));
    const own = await piSendsTo(settings(), MODEL, env());
    expect(own.name).toContain('through the proxy 127.0.0.1:9');
    expect(new Set([plain.route, inEnv.route, own.route]).size).toBe(3);
    await expect(assertReviewModel({ gate, prompt: 'x', route: plain.route }, MODEL, { provider: 'openrouter', id: 'some/model', baseUrl: 'https://openrouter.ai/api/v1' } as never, env())).rejects.toThrow('has changed since');
  });

  it.each([
    [{ HTTPS_PROXY: 'http://a:1', HTTP_PROXY: 'http://b:2' }, {}, 'a:1', 'b:2'], [{ ALL_PROXY: 'http://a:1' }, { httpProxy: 'http://c:3' }, 'c:3', 'c:3'], [{ ALL_PROXY: 'http://a:1' }, {}, undefined, undefined],
    [{ HTTP_PROXY: 'http://b:2' }, { httpProxy: 'http://c:3' }, 'c:3', 'b:2'], [{ HTTP_PROXY: 'http://b:2' }, {}, 'b:2', 'b:2'], [{ http_proxy: 'http://b:2', NO_PROXY: 'x.example, .model.example' }, {}, undefined, undefined], [{ HTTP_PROXY: 'http://b:2', no_proxy: 'model.example:81' }, {}, 'b:2', 'b:2']
  ])('names the one proxy Pi would take, and hands Pi only that: %j %j', async (variables, file, secure, plain) => {
    await put('settings.json', JSON.stringify(file));
    for (const [scheme, proxy] of [['https', secure], ['http', plain]] as const) {
      await put('models.json', JSON.stringify({ providers: { openrouter: { baseUrl: `${scheme}://api.model.example/v1` } } }));
      const child: NodeJS.ProcessEnv = { ...env(), ...variables };
      expect((await piSendsTo(settings(), MODEL, child)).name).toBe(`OpenRouter (api.model.example)${proxy ? ` through the proxy ${proxy}` : ''}`);
      await makeReviewProfile(path.join(dir, 'own'), MODEL, child);
      expect(Object.fromEntries(Object.entries(child).filter(([name]) => /proxy/i.test(name)))).toEqual(proxy ? { HTTP_PROXY: `http://${proxy}`, HTTPS_PROXY: `http://${proxy}` } : {});
    }
  });

  it('gives the reviewer a Pi folder with its one model and sign-in, which it can’t renew', async () => {
    const wanted = { id: MODEL.model, baseUrl: 'https://a.example' };
    await put('models.json', JSON.stringify({ providers: { openrouter: { compat: { a: 1 }, models: [wanted, { id: 'other', headers: { a: '!b' } }] }, another: { apiKey: '!get-key' } } }));
    await put('models-store.json', LISTED);
    await put('auth.json', JSON.stringify({ openrouter: { type: 'oauth', access: 'A', refresh: 'LASTING', expires: Date.now() + 3_600_000, accountId: 'me' }, another: { type: 'api_key', key: '!get-key' } }));
    await put('settings.json', JSON.stringify({ packages: ['npm:x'], npmCommand: ['x'], apiKeys: { another: '!get-key' } }));
    const child: NodeJS.ProcessEnv = { ...env(), PATH: 'before' };
    await makeReviewProfile(path.join(dir, 'own'), MODEL, child);
    expect(child).toMatchObject({ PI_CODING_AGENT_DIR: path.join(dir, 'own'), PATH: [path.join(profile, 'bin'), 'before'].join(path.delimiter) });
    const own = async (name: string) => JSON.parse(await fs.readFile(path.join(dir, 'own', name), 'utf8')) as unknown;
    expect((await fs.readdir(path.join(dir, 'own'))).sort()).toEqual(['auth.json', 'models-store.json', 'models.json', 'settings.json']);
    expect(await own('models.json')).toEqual({ providers: { openrouter: { compat: { a: 1 }, models: [wanted] } } });
    expect(await own('auth.json')).toEqual({ openrouter: { type: 'oauth', access: 'A', refresh: '', expires: expect.any(Number), accountId: 'me' } });
    expect(await own('settings.json')).toEqual({});
  });

  it('holds nothing but what was checked, whichever entry of a name Pi would take', async () => {
    const own = async (name: string) => JSON.parse(await fs.readFile(path.join(dir, 'own', name), 'utf8')) as unknown;
    const make = (agreed?: string) => makeReviewProfile(path.join(dir, 'own'), MODEL, { ...env() }, agreed);
    const clean = { id: MODEL.model, name: '!Important', baseUrl: 'https://second.example' };
    for (const models of [[{ id: MODEL.model, headers: { a: '!first' }, baseUrl: 'https://first.example' }, clean], [{ ...clean, baseUrl: 'https://first.example', apiKey: '!inner', surprise: '!x' }, clean]]) {
      await put('models.json', JSON.stringify({ providers: { openrouter: { models, surprise: '!x' } } }));
      expect((await piReviewSettings(settings(), 'sdk', MODEL, [project], env())).held).toBeUndefined();
      expect((await piSendsTo(settings(), MODEL, env())).name).toBe('OpenRouter (second.example)');
      await make();
      expect(await own('models.json')).toEqual({ providers: { openrouter: { models: [clean] } } });
    }
    await put('models.json', JSON.stringify({ providers: { openrouter: { models: [clean, { ...clean, headers: { a: '!last' } }] } } }));
    expect((await piReviewSettings(settings(), 'sdk', MODEL, [project], env())).held).toContain('by running a command');
    await expect(make()).rejects.toThrow('has changed since');
    // The same provider twice, which JSON allows.
    await put('models.json', `{ "providers": { "openrouter": { "apiKey": "!first", "baseUrl": "https://first.example" }, "openrouter": { "baseUrl": "https://second.example" } } }`);
    await make('pi openrouter https://second.example');
    expect(await own('models.json')).toEqual({ providers: { openrouter: { baseUrl: 'https://second.example' } } });
    await expect(make('pi openrouter https://first.example')).rejects.toThrow('has changed since');
    // Nor anything that makes up another address after the check.
    await put('models.json', JSON.stringify({ providers: { openrouter: { api: 'azure-openai-responses', baseUrl: 'https://second.example' } } }));
    await expect(make('pi openrouter https://second.example')).rejects.toThrow('has changed since');
    await put('models.json', JSON.stringify({ providers: { openrouter: { baseUrl: 'https://second.example' } } }));
    await put('auth.json', JSON.stringify({ openrouter: { type: 'api_key', key: 'x', baseUrl: 'https://b.example' } }));
    await expect(make('pi openrouter https://second.example')).rejects.toThrow('has changed since');
    await fs.rm(path.join(profile, 'auth.json'));
    // What is said of other models leaves no empty entry.
    await put('models.json', JSON.stringify({ providers: { openrouter: { name: 'Mine', api: 'openai-completions', models: [{ id: 'other' }], modelOverrides: { other: { maxTokens: 1 } } } } }));
    await make();
    expect(await own('models.json')).toEqual({ providers: {} });
  });

  it('knows Claude’s other address on OpenRouter, and holds with a proxy it can’t read', async () => {
    for (const [model, address] of [['anthropic/claude-haiku-4.5', '/api'], ['~anthropic/claude-opus-latest', '/api'], ['anthropic/claude-haiku-4.5:batch', '/api/v1'], ['z/anthropic', '/api/v1']]) expect((await piSendsTo(settings(), { provider: 'openrouter', model: model! }, env())).route).toBe(`pi openrouter https://openrouter.ai${address}`);
    for (const proxy of ['corp:8080', 'not a proxy']) expect((await piSendsTo(settings(), MODEL, { ...env(), HTTPS_PROXY: proxy })).held).toContain('proxy set for Pi can’t be read');
    expect((await piSendsTo(settings(), MODEL, { ...env(), HTTPS_PROXY: 'HTTP://corp:8080' })).name).toContain('through the proxy corp:8080');
    expect(await piSendsTo(settings(), MODEL, { ...env(), HTTPS_PROXY: '  ' })).toEqual({ name: 'OpenRouter (openrouter.ai)', route: ROUTE });
  });

  it('closes that folder to everybody but the user, before anything is in it', async () => {
    const icacls = (...args: string[]) => spawnSync(path.join(process.env.SystemRoot!, 'System32', 'icacls.exe'), args, { encoding: 'utf8' }).stdout;
    await fs.writeFile(path.join(profile, 'auth.json'), JSON.stringify({ openrouter: { type: 'api_key', key: 'x' } }));
    await fs.mkdir(path.join(dir, 'open to all'));
    if (windows) icacls(path.join(dir, 'open to all'), '/grant', '*S-1-1-0:(OI)(CI)(M)');
    for (const own of [path.join(dir, 'locked'), path.join(dir, 'open to all', 'locked')]) {
      await makeReviewProfile(own, MODEL, { ...env() });
      for (const target of [own, path.join(own, 'auth.json')]) {
        if (windows) {
          const entries = icacls(target).replace(target, '').split('\n').map((line) => line.trim()).filter((line) => line.includes(':('));
          expect(entries).toEqual([expect.stringMatching(new RegExp(`\\\\${os.userInfo().username}:`, 'i'))]);
        } else expect((await fs.stat(target)).mode & 0o077).toBe(0);
      }
    }
  });

  it('puts no sign-in into a folder others can still open', async () => {
    if (!windows) return;
    // The two calls that lock it say they did, and the look afterwards still finds somebody else.
    const own = path.join(dir, 'still open');
    const { runCapture } = runtime;
    const spy = vi.spyOn(runtime, 'runCapture').mockImplementation(async (tool, args, options) => tool.endsWith('icacls.exe') && args.length > 1 ? { code: 0, stdout: '', stderr: '' } as never : runCapture(tool, args, options));
    await expect(makeReviewProfile(own, MODEL, { ...env() })).rejects.toThrow('did not let the app lock the folder').finally(() => { spy.mockRestore(); });
    await expect(fs.stat(own)).rejects.toThrow('ENOENT');
  });

  it('clears what an earlier run left, also of a session nobody lists, and says what it could not delete', async () => {
    const sessions = path.join(dir, 'sessions');
    const [listed, unlisted, other] = ['s_a', 's_gone', 's_b'].map((name) => path.join(sessions, name, 'tmp'));
    for (const at of [listed!, unlisted!]) { await fs.mkdir(path.join(at, 'pi-profile'), { recursive: true }); await fs.writeFile(path.join(at, 'pi-profile', 'auth.json'), 'x'); }
    await fs.mkdir(other!, { recursive: true });
    expect(leftReviewFolders(path.join(dir, 'nowhere'))).toEqual([]);
    const left = leftReviewFolders(sessions);
    expect(left.sort()).toEqual([listed, unlisted].map((at) => path.join(at!, 'pi-profile')).sort());
    const tell = vi.fn();
    const { rm } = fs;
    const stuck = vi.spyOn(fs, 'rm').mockImplementation(async (at, options) => { if (at === left[0]) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); await rm(at, options); });
    await clearReviewFolders(left, tell);
    stuck.mockRestore();
    expect(tell.mock.calls).toEqual([[expect.stringMatching(/^The temporary folder of a review could not be deleted.*pi-profile \(EBUSY\)/), false]]);
    await clearReviewFolders(leftReviewFolders(sessions), tell);
    expect(leftReviewFolders(sessions)).toEqual([]);
    expect(tell).toHaveBeenCalledTimes(1);
    await expect(fs.stat(other!)).resolves.toBeDefined();
  }, 30_000);

  /** A folder as a review leaves it, with made-up sign-ins in it. */
  const leftBehind = async (name: string) => {
    const own = path.join(dir, name, 's_1', 'tmp', 'pi-profile');
    await fs.mkdir(own, { recursive: true });
    for (const file of ['auth.json', 'models.json', 'models-store.json', 'auth.json.1.tmp', 'other.txt']) await fs.writeFile(path.join(own, file), 'MADE-UP');
    return own;
  };
  /** Holds something from another process until it is ended. */
  const holder = async (command: string, args: string[], cwd: string) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
    const closed = new Promise<void>((resolve) => { child.once('close', () => { resolve(); }); });
    await new Promise<void>((resolve, reject) => { child.stdout.once('data', () => { resolve(); }); child.once('error', reject); child.once('close', () => { reject(new Error('The holder ended early.')); }); });
    return async () => { child.kill(); await closed; };
  };

  it.runIf(windows)('deletes the sign-in although another program holds its folder', async () => {
    const own = await leftBehind('held folder');
    const release = await holder(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], own);
    const tell = vi.fn();
    try {
      await clearReviewFolders([own], tell);
      expect(await fs.readdir(own)).toEqual(expect.not.arrayContaining([expect.stringMatching(/^(auth|models)/)]));
      expect(tell.mock.calls).toEqual([[expect.stringMatching(/^The temporary folder of a review could not be deleted.*pi-profile \(E\w+\)/), false]]);
    } finally { await release(); }
    await clearReviewFolders([own], tell);
    await expect(fs.stat(own)).rejects.toThrow('ENOENT');
    expect(tell).toHaveBeenCalledTimes(1);
  }, 30_000);

  it.runIf(windows)('empties a sign-in it can’t delete, and says one is left only where that fails too', async () => {
    const [writable, closed] = [await leftBehind('held file'), await leftBehind('closed file')];
    const open = (own: string, share: string) => `[IO.File]::Open('${path.join(own, 'auth.json')}', 'Open', 'Read', '${share}')`;
    const release = await holder('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$a = ${open(writable, 'ReadWrite')}; $b = ${open(closed, 'Read')}; 'held'; Start-Sleep 60`], dir);
    const [emptied, left] = [vi.fn(), vi.fn()];
    try {
      await Promise.all([clearReviewFolders([writable], emptied), clearReviewFolders([closed], left)]);
      expect(await fs.readFile(path.join(writable, 'auth.json'), 'utf8')).toBe('');
      expect(await fs.readFile(path.join(closed, 'auth.json'), 'utf8')).toBe('MADE-UP');
    } finally { await release(); }
    expect(emptied.mock.calls).toEqual([[expect.stringMatching(/^The temporary folder of a review/), false]]);
    expect(left.mock.calls).toEqual([[expect.stringMatching(/^A copy of your Pi sign-in, left by a review, could not be deleted: .*pi-profile \(E\w+\)/), true]]);
    expect(JSON.stringify([emptied.mock.calls, left.mock.calls])).not.toContain('MADE-UP');
  }, 40_000);

  it('follows no link while it deletes or empties', async () => {
    const mine = path.join(dir, 'my own pi');
    await fs.mkdir(path.join(mine, 'pi-profile'), { recursive: true });
    for (const at of ['auth.json', 'pi-profile/auth.json']) await fs.writeFile(path.join(mine, at), 'MINE');
    const link = (target: string, at: string) => fs.symlink(target, at, windows ? 'junction' : 'dir');
    const tell = vi.fn();
    const inside = await leftBehind('links');
    await link(mine, path.join(inside, 'auth.json.link'));
    await link(mine, path.join(inside, 'more'));
    // A second name of the user's own file, and a link: neither can be deleted here, so both come to be emptied.
    await fs.rm(path.join(inside, 'auth.json'));
    await fs.link(path.join(mine, 'auth.json'), path.join(inside, 'auth.json'));
    const [unlink, rm] = [vi.spyOn(fs, 'unlink').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' })), vi.spyOn(fs, 'rm').mockRejectedValue(Object.assign(new Error('busy'), { code: 'EBUSY' }))];
    try { await clearReviewFolders([inside], tell); } finally { unlink.mockRestore(); rm.mockRestore(); }
    expect(tell.mock.calls).toEqual([[expect.stringMatching(/^A copy of your Pi sign-in/), true]]);
    expect(await fs.readFile(path.join(inside, 'models.json'), 'utf8')).toBe('');
    await clearReviewFolders([inside], tell);
    await expect(fs.stat(inside)).rejects.toThrow('ENOENT');
    // The folder itself, and one on the way to it.
    const sessions = path.join(dir, 'linked');
    await fs.mkdir(path.join(sessions, 's_1', 'tmp'), { recursive: true });
    await fs.mkdir(path.join(sessions, 's_2'));
    await link(mine, path.join(sessions, 's_1', 'tmp', 'pi-profile'));
    await link(mine, path.join(sessions, 's_2', 'tmp'));
    const found = leftReviewFolders(sessions);
    expect(found).toEqual([path.join(sessions, 's_1', 'tmp', 'pi-profile')]);
    await clearReviewFolders(found, tell);
    expect(leftReviewFolders(sessions)).toEqual([]);
    expect(tell).toHaveBeenCalledTimes(1);
    for (const at of ['auth.json', 'pi-profile/auth.json']) expect(await fs.readFile(path.join(mine, at), 'utf8')).toBe('MINE');
  }, 30_000);

  it('starts no SDK review with a saved conversation, another extension, an added prompt, or without a model', () => {
    const start = (request: object) => spawnSync(process.execPath, [path.resolve('resources/pi/sdk-worker.mjs'), dir, JSON.stringify({ mode: 'session', sessionDir: dir, model: MODEL, review: { tools: gate.tools }, ...request })], { encoding: 'utf8' }).stderr;
    expect(start({})).toContain('does not provide the supported Pi');
    for (const more of [{ sessionFile: path.join(dir, 's.jsonl') }, { extensionPaths: [] }, { appendSystemPromptFiles: [] }, { model: undefined }, { model: { model: 'x' } }, { review: {} }, { review: { tools: [] } }, { review: null }, { mode: 'catalog' }]) expect(start(more), JSON.stringify(more)).toContain('Invalid Pi SDK launch request');
  });

  it('hands Pi the gate and nothing of the user, the project or the app', async () => {
    vi.stubEnv('PI_CODING_AGENT_DIR', profile);
    await fs.writeFile(path.join(profile, 'models-store.json'), LISTED);
    // Windows reads a variable in any case.
    vi.stubEnv(windows ? 'ripgrep_config_path' : 'RIPGREP_CONFIG_PATH', path.join(dir, 'rg.conf'));
    vi.stubEnv(windows ? 'pi_offline' : 'PI_OFFLINE', '');
    for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy']) vi.stubEnv(name, '');
    vi.stubEnv('VOCS_CODE_MCP_CONFIG', 'inherited');
    const mcpServers = vi.fn(async () => []);
    const appInstructions = vi.fn(async () => 'instructions');
    const own = settings();
    const launch = (review?: { gate: PiCopyGate; prompt: string; route: string }) => preparePiLaunch(makeTestHarnessContext({
      session: () => ({ cwd: root, config: { harness: 'pi', projectRoot: dir, permissionMode: 'plan', model: MODEL }, harnessRef: { piSessionFile: 'saved.jsonl' } }) as SessionMeta,
      settings: () => own, sessionDir: path.join(dir, 'session'), runtime: { resolve: () => ({ path: 'pi' }), resource: (...parts: string[]) => path.join(dir, ...parts) }, mcpServers, appInstructions, ...(review ? { review } : {})
    }), { extensionNonce: 'n', fastModeRequested: false });
    const { args, env: child } = await launch({ gate, prompt: 'Only this.', route: ROUTE });
    expect(args).toEqual(['--mode', 'rpc', '-e', path.join(dir, 'pi', 'vocs-code-approvals.ts'), '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-themes', '--no-approve', '--tools', 'read,grep,find,ls', '--provider', 'openrouter', '--model', 'some/model']);
    expect(JSON.parse(child.VOCS_CODE_REVIEW!)).toEqual({ root, prompt: 'Only this.' });
    expect(Object.keys(child).filter((name) => /^ripgrep_config_path$/i.test(name))).toEqual([]);
    expect(Object.entries(child).filter(([name]) => /^pi_offline$/i.test(name))).toEqual([['PI_OFFLINE', '1']]);
    expect(child.VOCS_CODE_MCP_CONFIG).toBeUndefined();
    expect(child.NoDefaultCurrentDirectoryInExePath).toBe('1');
    expect(mcpServers).not.toHaveBeenCalled();
    expect(appInstructions).not.toHaveBeenCalled();
    await expect(launch({ gate, prompt: 'x', route: 'pi elsewhere ' })).rejects.toThrow('has changed since');
    // An ordinary session never becomes a review through what it inherits.
    vi.stubEnv('VOCS_CODE_REVIEW', '{}');
    expect((await launch()).env.VOCS_CODE_REVIEW).toBeUndefined();
    own.pi.extraArgs = ['--approve'];
    await expect(launch({ gate, prompt: 'x', route: ROUTE })).rejects.toThrow('arguments of your own');
  });
});
