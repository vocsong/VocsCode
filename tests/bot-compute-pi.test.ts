import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { hostAvailability } from '../src/main/bot-compute-runtime';
import { PiAdapter } from '../src/main/harness/pi';
import { emptyUsage } from '../src/main/models/static-models';
import { defaultSettings } from '../src/main/settings';
import type { SessionEvent, SessionMeta } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';
import { scriptedModel } from './support/scripted-model';

const binary = process.env.VOCS_CODE_COMPUTE_PI;
it.runIf(binary)('runs installed Pi against a local scripted endpoint, checks every edit and refuses out-of-tree access', async () => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'compute-pi-')));
  const profile = path.join(dir, 'profile');
  const cwd = path.join(dir, 'repo');
  const model = { provider: 'scripted', model: 'compute-fixture' };
  const calls = [
    { tool: 'read', args: { path: '../outside' } },
    { tool: 'write', args: { path: 'denied', content: 'not written' } },
    { tool: 'write', args: { path: 'allowed', content: 'saved' } },
  ];
  const provider = await scriptedModel(({ step }) => calls[step] ? { calls: [calls[step]!] } : { text: 'Done' });
  const events: SessionEvent[] = [];
  const settings = defaultSettings();
  const meta = { cwd, usage: emptyUsage(), config: { harness: 'pi', piRuntime: 'cli', permissionMode: 'ask', projectRoot: cwd, model }, harnessRef: {} } as SessionMeta;
  const approve = vi.fn().mockResolvedValueOnce({ optionId: 'deny' }).mockResolvedValueOnce({ optionId: 'allow' });
  const adapter = new PiAdapter(makeTestHarnessContext({
    session: () => meta, settings: () => settings, sessionDir: path.join(dir, 'session'), tempDir: path.join(dir, 'tmp'),
    runtime: { resolve: () => ({ path: binary }), resource: (...parts: string[]) => path.resolve('resources', ...parts) },
    authorizeCompute: () => {}, requestApproval: approve, emit: e => events.push(e),
  }));
  try {
    await fs.mkdir(profile); await fs.mkdir(cwd);
    await fs.writeFile(path.join(dir, 'outside'), 'PRIVATE-FIXTURE');
    await fs.writeFile(path.join(profile, 'auth.json'), JSON.stringify({ scripted: { type: 'api_key', key: 'fixture-not-a-credential' } }));
    await fs.writeFile(path.join(profile, 'models.json'), JSON.stringify({ providers: { scripted: { baseUrl: `${provider.url}/v1`, api: 'openai-completions', models: [{ id: model.model, name: 'Compute' }] } } }));
    for (const key of Object.keys(process.env)) if (/TOKEN|API_KEY|AUTHORIZATION|SECRET/i.test(key)) vi.stubEnv(key, undefined);
    vi.stubEnv('PI_CODING_AGENT_DIR', profile); vi.stubEnv('PI_TELEMETRY', '0');
    vi.stubEnv('HOME', dir); vi.stubEnv('USERPROFILE', dir);
    const check = hostAvailability({ resolve: vi.fn().mockReturnValue({ path: binary }), availability: vi.fn() }, () => settings, async () => undefined);
    const binding = { runtime: 'pi', botId: 'fixture', hostCap: 1, model };
    expect(await check({ ...binding, runtime: 'antigravity' })).toBe('runtime');
    await fs.rename(path.join(profile, 'auth.json'), path.join(profile, 'removed'));
    expect(await check(binding)).toBe('sign-in');
    await fs.rename(path.join(profile, 'removed'), path.join(profile, 'auth.json'));
    expect(await check(binding)).toBeUndefined();
    await adapter.start();
    await adapter.send({ text: 'Edit a file', mode: 'now' });
    await vi.waitFor(() => expect(events.some(e => e.type === 'item.upsert' && e.item.kind === 'turn')).toBe(true), { timeout: 20000 });
    expect(approve).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(path.join(cwd, 'allowed'), 'utf8')).toBe('saved');
    expect(await fs.readdir(cwd)).toEqual(['allowed']);
    expect(JSON.stringify(provider.turns)).not.toContain('PRIVATE-FIXTURE');
  } finally {
    await adapter.dispose(); vi.unstubAllEnvs(); await provider.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10 });
  }
}, 45000);
