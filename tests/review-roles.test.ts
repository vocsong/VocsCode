/** One resolver for every session of a job, and what may be said about independence (N15, R03, R05). */
import { criteriaIn, criteriaOf } from '../src/shared/review';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeFileSettings, independence, managedHooks, modelFamily, resolveRoleSession, sendsTo } from '../src/main/review/roles';
import { botEffort, type Bot, type BotJob } from '../src/shared/bots';
import type { AppSettings, EffortLevel, ModelRef } from '../src/shared/types';

const chosen: ModelRef = { provider: 'anthropic', model: 'chosen-for-the-chat' };
const defaults = { claude: { provider: 'anthropic', model: 'claude-default' }, pi: { provider: 'openai', model: 'pi-default' } };

/** `BotJobs.config` as it was before the resolver, at f693ca97. */
function before(bot: Bot, job: BotJob, settings: AppSettings) {
  const effort = job.effort ?? botEffort(bot, settings.defaultEffort);
  const harness = job.jobHarness ?? bot.harness;
  const model = job.jobHarness ? settings.defaultModelByHarness[harness] : bot.model;
  return { harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

describe('N15: the builder runs on what it ran on before', () => {
  const harnesses = ['claude', 'pi', 'antigravity'] as const;
  const levels: (EffortLevel | undefined)[] = [undefined, 'low', 'high'];
  it('for every combination of job, bot and app settings', () => {
    let combinations = 0;
    for (const harness of harnesses) for (const jobHarness of [undefined, ...harnesses]) for (const model of [undefined, chosen]) for (const own of levels) for (const asked of levels) for (const app of levels) for (const known of [{}, defaults]) for (const call of levels) {
      const bot = { harness, ...(model ? { model } : {}), ...(own ? { effort: own } : {}) } as Bot;
      const job = { ...(jobHarness ? { jobHarness } : {}), ...(asked ? { effort: asked } : {}) } as BotJob;
      const settings = { ...(app ? { defaultEffort: app } : {}), defaultModelByHarness: known } as AppSettings;
      const { source, ...now } = resolveRoleSession('builder', job, bot, settings, call ? { effort: call } : {});
      expect(now).toEqual(before(bot, call ? { ...job, effort: call } : job, settings));
      // The role changes nothing yet.
      for (const role of ['standards', 'investigator'] as const) expect(resolveRoleSession(role, job, bot, settings, call ? { effort: call } : {})).toEqual({ ...now, source });
      combinations++;
    }
    expect(combinations).toBe(3 * 4 * 2 * 3 * 3 * 3 * 2 * 3);
  });

  it('R03: never passes the chat’s model to another harness', () => {
    const settings = { defaultModelByHarness: defaults } as unknown as AppSettings;
    expect(resolveRoleSession('standards', { jobHarness: 'claude' }, { harness: 'pi', model: chosen }, settings)).toEqual({ harness: 'claude', model: defaults.claude, source: { harness: 'job', model: 'app', effort: 'none' } });
  });

  it('R05: leaves the effort out where nobody set one, and says so', () => {
    const settings = { defaultModelByHarness: {} } as AppSettings;
    const found = resolveRoleSession('standards', {}, { harness: 'claude' }, settings);
    expect(found).not.toHaveProperty('effort');
    expect(found.source).toEqual({ harness: 'bot', model: 'none', effort: 'none' });
  });
});

describe('model families', () => {
  it.each([['claude-opus-5-6', 'claude'], ['us.anthropic.claude-sonnet-5-6-v1', 'claude'], ['gpt-6.2-sol', 'gpt'], ['openai/o4-mini', 'gpt'], ['gemini-4-neon', 'gemini'], ['glm-6', 'glm'], ['scripted', 'unknown'], [undefined, 'unknown']] as const)('%s is %s', (model, family) => {
    expect(modelFamily(model)).toBe(family);
  });
  it('never calls an unknown family the same or a different one', () => {
    expect(independence('claude-opus-5-6', 'claude-haiku-5-5')).toBe('same');
    expect(independence('gpt-6.2', 'claude-opus-5-6')).toBe('different');
    expect(independence('scripted', 'scripted')).toBe('unknown');
    expect(independence('claude-opus-5-6', undefined)).toBe('unknown');
  });
});

describe('a sign-in in Claude Code’s own settings files, which a reviewer doesn’t load', () => {
  const dirs: string[] = [];
  afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });
  async function ask(files: Record<string, unknown>, sources = ['user', 'project', 'local']) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-review-signin-'));
    dirs.push(dir);
    for (const [name, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fs.writeFile(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
    }
    return claudeFileSettings(sources, path.join(dir, 'project'), { CLAUDE_CONFIG_DIR: path.join(dir, 'home') });
  }
  it.each([[{ apiKeyHelper: 'x' }, 'apiKeyHelper'], [{ env: { ANTHROPIC_AUTH_TOKEN: 'secret-value' } }, 'ANTHROPIC_AUTH_TOKEN'], [{ env: { CLAUDE_CODE_USE_BEDROCK: '1' } }, 'CLAUDE_CODE_USE_BEDROCK'], [{ awsAuthRefresh: 'x' }, 'awsAuthRefresh'], [{ proxyAuthHelper: 'secret-value' }, 'proxyAuthHelper']])('holds the review and names it: %j', async (settings, name) => {
    for (const file of ['home/settings.json', 'project/.claude/settings.json', 'project/.claude/settings.local.json']) {
      const { held } = await ask({ [file]: settings });
      expect(held).toContain(name);
      expect(held).not.toContain('secret-value');
    }
  });
  it.each(['ANTHROPIC_BASE_URL', 'https_proxy', 'ALL_PROXY', 'NODE_EXTRA_CA_CERTS', 'USE_BUILTIN_RIPGREP', 'RIPGREP_CONFIG_PATH'])('holds it for %s in .claude.json, which Claude Code always reads', async (name) => {
    for (const file of ['home/.claude.json', 'home/.config.json']) {
      const { held } = await ask({ [file]: { env: { [name]: 'secret-value' } } }, []);
      expect(held).toContain(name);
      expect(held).toContain(path.basename(file));
      expect(held).not.toContain('secret-value');
    }
    expect((await ask({ 'home/.claude.json': '{' }, [])).held).toMatch(/can’t be read/);
    expect(await ask({ 'home/.claude.json': { env: { FOO: '1' }, model: 'x', mcpServers: {} } }, [])).toEqual({});
  });
  it('holds it for a variable that takes the code somewhere the app can’t name', async () => {
    const ask = (env: NodeJS.ProcessEnv) => claudeFileSettings([], '', { CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), 'vocs-no-such-folder'), ...env });
    for (const env of [{ CLAUDE_CODE_USE_BEDROCK: '1' }, { ANTHROPIC_CUSTOM_HEADERS: 'secret-value' }, { ANTHROPIC_UNIX_SOCKET: 'secret-value' }, { NODE_EXTRA_CA_CERTS: 'secret-value' }, { HTTPS_PROXY: 'socks5://secret-value' }]) {
      const { held } = await ask(env);
      expect(held).toContain(Object.keys(env)[0]);
      expect(held).not.toContain('secret-value');
    }
    expect(await ask({ CLAUDE_CODE_USE_BEDROCK: '0', HTTPS_PROXY: 'http://proxy.example.invalid' })).toEqual({});
  });
  it('is no concern where jobs don’t load that file either', async () => {
    expect(await ask({ 'project/.claude/settings.json': { apiKeyHelper: 'x' } }, ['user'])).toEqual({});
  });
  it('holds it if a file can’t be read, since nobody can tell', async () => {
    expect((await ask({ 'home/settings.json': '{' })).held).toMatch(/can’t be read/);
  });
  it('passes model and effort on, so the reviewer runs as the job does', async () => {
    expect(await ask({ 'home/settings.json': { model: 'opus', effortLevel: 'high', env: { FOO: '1' }, hooks: {} }, 'project/.claude/settings.json': { model: 'sonnet' } })).toEqual({ model: 'sonnet', effort: 'high' });
    expect(await ask({})).toEqual({});
  });
});

describe('what an administrator’s settings run in every session', () => {
  afterEach(() => { vi.doUnmock('@anthropic-ai/claude-agent-sdk'); vi.resetModules(); });
  const answer = async (resolveSettings: () => Promise<object>) => { vi.doMock('@anthropic-ai/claude-agent-sdk', () => ({ resolveSettings })); return managedHooks(); };
  it('holds a review while hooks are among them, or while nobody can tell', async () => {
    expect(await answer(async () => ({ effective: { hooks: { PreToolUse: [] } } }))).toContain('run hooks in every session');
    vi.resetModules();
    expect(await answer(async () => { throw new Error('locked'); })).toContain('can’t be read');
    vi.resetModules();
    expect(await answer(async () => ({ effective: { env: { DISABLE_TELEMETRY: '1' }, model: 'opus' } }))).toBeUndefined();
    for (const effective of [{ env: { HTTPS_PROXY: 'secret-value' } }, { apiKeyHelper: 'secret-value' }, { proxyAuthHelper: 'secret-value' }, { policyHelper: { path: 'secret-value' } }]) {
      vi.resetModules();
      const held = await answer(async () => ({ effective }));
      expect(held).toMatch(/HTTPS_PROXY|apiKeyHelper|proxyAuthHelper|policyHelper/);
      expect(held).not.toContain('secret-value');
    }
  });
});

describe('who gets the code', () => {
  const provider = (over: object) => ({ providers: [{ id: 'p', kind: 'anthropic', name: 'Gateway', baseUrl: 'https://gateway.example.invalid/v1', enabled: true, hasApiKey: false, models: [], ...over }] }) as unknown as AppSettings;
  it('is named as the launch would work it out', () => {
    const model: ModelRef = { provider: 'p', model: 'm' };
    expect(sendsTo(provider({}), model, {})).toEqual({ name: 'Gateway (gateway.example.invalid)', route: 'https://gateway.example.invalid/v1' });
    expect(sendsTo(provider({ baseUrl: '' }), model, {}).name).toBe('Anthropic');
    expect(sendsTo({ providers: [] } as unknown as AppSettings, undefined, { ANTHROPIC_BASE_URL: 'https://proxy.example.invalid' }).name).toBe('proxy.example.invalid');
    // A proxy is named without the password in it, and is part of what is agreed to.
    const proxied = sendsTo(provider({}), model, { https_proxy: 'http://me:secret@proxy.example.invalid:8080' });
    expect(proxied.name).toBe('Gateway (gateway.example.invalid) through the proxy proxy.example.invalid:8080');
    expect(proxied.route).not.toBe('https://gateway.example.invalid/v1');
    expect(sendsTo(provider({}), model, { HTTPS_PROXY: 'http://proxy.example.invalid', NO_PROXY: '.example.invalid' }).name).toBe('Gateway (gateway.example.invalid)');
  });
});

describe('E04: the user’s criteria', () => {
  it('are one per line, whatever list they were copied from', () => {
    expect(criteriaOf('1. One\n- Two\n\n  * [ ] Three\nAC4: Four\nTwo\n2.5 seconds at most')).toEqual(['One', 'Two', 'Three', 'Four', '2.5 seconds at most']);
  });
  it('are suggested from a task that names them, and from no other', () => {
    expect(criteriaIn('Fix it.\n\n## Acceptance criteria\n\n- Runs once\n  also when late\n- Shows it\n\n## Notes\n- Not this')).toEqual(['Runs once also when late', 'Shows it']);
    expect(criteriaIn('When I close the app, it recovers.\n\n1. Never twice.\n2. No badge.')).toEqual(['Never twice.', 'No badge.']);
    expect(criteriaIn('Tidy it.\n- a.ts\n- b.ts')).toEqual([]);
    expect(criteriaIn('Criteria:\nNone so far.\n- a.ts')).toEqual([]);
  });
});
