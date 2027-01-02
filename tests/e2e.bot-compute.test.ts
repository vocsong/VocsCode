import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { deferred } from '../src/main/util/async';
import type { BotComputeCommand } from '../src/shared/bot-compute-view';
import { git, launchBotsApp, type BotsApp, type BotsAppOptions } from './support/bots-app';

// Two real app profiles on the test OS. Neither endpoint uses an account or a live model.
async function launch(answer: BotsAppOptions['answer'], env?: Record<string, string>) {
  return launchBotsApp({ answer, harness: 'pi', files: { 'example.txt': 'before\n' }, env: { ...env, VOCS_CODE_BOT_COMPUTE: '1', PI_TELEMETRY: '0' } });
}
async function setup(world: BotsApp, name: string) {
  const bot = await world.invoke('bots:create', { name, role: '', color: 'blue', harness: 'pi', model: { provider: 'scripted-pi', model: 'scripted' },
    projects: 'all', permissionMode: 'full-auto', merge: 'ask', proactivity: 'off', hours: { from: 0, to: 24 } });
  const view = async (command?: BotComputeCommand) => {
    const state = await world.invoke('bots:compute', { id: bot.id, command });
    if (!state) throw Error('Missing compute projection');
    return state;
  };
  expect((await view()).hosting).toBe(false);
  await world.win.getByRole('group', { name: 'Session list layout' }).getByRole('button', { name: 'Bots' }).click({ timeout: 5000 });
  await world.win.getByTestId('bot-row').getByText(name).click({ timeout: 5000 });
  const panel = world.win.getByRole('group', { name: 'Bot compute' });
  await panel.getByText('Machine settings').click({ timeout: 8000 });
  return { bot, view, panel };
}

for (const mode of ['direct', 'relay']) it.runIf(process.env.VOCS_CODE_E2E_UI === '1' && (mode === 'direct' || process.env.VOCS_COMPUTE_RELAY_TEST === '1'))(`${mode}: pairs two profiles, hands off a bot job and recovers the original host history`, async ({ onTestFinished }) => {
  const relay = mode === 'relay' ? await (await import('./support/compute-app-relay')).appRelay() : undefined;
  if (relay) onTestFinished(() => relay.close());
  const release = deferred<void>();
  const pc = await launch(turn => turn.tools.includes('start_job') && turn.step === 0
    ? { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Paired edit', brief: 'Change example on the host.' } }] } : { text: 'Scheduled' }, relay?.env(0));
  const host = await launch(async turn => {
    if (turn.prompt.includes('Continue original')) return { text: 'Follow-up complete' };
    if (turn.step) return { text: 'Host complete' };
    await release.promise;
    return { calls: [{ tool: 'edit', args: { path: 'example.txt', edits: [{ oldText: 'before', newText: 'after' }] } }] };
  }, relay?.env(1)).catch(async error => { await pc.close(); throw error; });
  try {
    expect(pc.dir).not.toBe(host.dir);
    expect(pc.model.url).not.toBe(host.model.url);
    git(host.project, 'remote', 'set-url', 'origin', pc.origin);
    git(host.project, 'fetch', '-q', 'origin');
    git(host.project, 'switch', '-C', 'main', 'origin/main');
    expect(git(host.project, 'rev-parse', 'HEAD')).toBe(git(pc.project, 'rev-parse', 'HEAD'));
    await fs.appendFile(path.join(pc.project, 'README.md'), 'PC only\n');
    const a = await setup(pc, 'Controller');
    const b = await setup(host, 'Worker');
    await b.panel.getByText('Enable hosting').click();
    await b.panel.getByText('Open pairing window').click({ timeout: 5000 });
    const port = (await b.view()).port;
    await a.panel.getByLabel('LAN or private VPN address').fill(`Mac@127.0.0.1:${port}`);
    await a.panel.getByText('Pair directly').click();
    await viWait(async () => expect((await a.view()).pairing?.fingerprint).toBeTruthy());
    expect((await b.view()).pairing?.fingerprint).toBe((await a.view()).pairing?.fingerprint);
    for (const side of [a, b]) {
      await side.panel.getByLabel('Fingerprints match').check({ timeout: 5000 });
      await side.panel.getByText('Confirm on this machine').click();
    }
    await viWait(async () => expect((await b.view()).peers).toHaveLength(1));
    await host.app.evaluate(({ dialog }, root) => { dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] }); }, host.project);
    await b.panel.getByText('Link checkout').click({ timeout: 5000 });
    await viWait(async () => expect((await b.view()).peers[0]?.links).toHaveLength(1));
    await viWait(async () => expect((await a.view()).machines[1]).toMatchObject({ online: true, unavailable: undefined }));
    if (relay) {
      for (const [world, side] of [[host, b], [pc, a]] as const) {
        expect((await world.invoke('remote:signIn', undefined)).registered).toBe(true);
        await viWait(async () => expect((await side.view()).relayAvailable).toBe(true));
        await side.panel.getByLabel('Allow encrypted relay fallback').click({ timeout: 5000 });
        await viWait(async () => expect((await side.view()).relayPeers).toHaveLength(1));
        await side.panel.getByRole('button', { name: /Use fallback:/ }).click({ timeout: 5000 });
        await viWait(async () => expect((await side.view()).relayPeers[0]?.label).toContain('selected'));
      }
      await pc.app.evaluate((_, value) => { Object.assign(globalThis, { offlineComputePort: value }); }, port);
      await fs.writeFile(path.join(pc.dir, 'data', 'fixture-outage'), String(port));
      await viWait(async () => expect(relay.bytes().length, `upgrades: ${relay.admitted}`).toBeGreaterThan(1000));
      await viWait(async () => expect((await a.view()).machines[1]?.online).toBe(true));
      if (process.env.VOCS_COMPUTE_RELAY_SHOT) await a.panel.screenshot({ path: process.env.VOCS_COMPUTE_RELAY_SHOT });
    }
    const machine = (await a.view()).machines[1]!.id;
    await a.panel.getByRole('combobox', { name: /^Run on/ }).selectOption(machine, { timeout: 5000 });
    await a.panel.getByLabel('Task', { exact: true }).fill('Make the paired edit');
    await viWait(async () => expect(await a.panel.getByText('Run on Mac', { exact: true }).isEnabled()).toBe(true));
    await a.panel.getByText('Machine settings').click();
    if (process.env.VOCS_COMPUTE_SHOT) await a.panel.screenshot({ path: process.env.VOCS_COMPUTE_SHOT });
    // Drop only framed admission receipts in the isolated host process. Production still
    // authenticates both sides, commits, launches and retries via the real desktop queue.
    await host.app.evaluate(() => {
      const tls = process.getBuiltinModule('node:tls') as typeof import('node:tls');
      const proto = tls.TLSSocket.prototype;
      const write = proto.write;
      const fault = { drops: 0, restore: () => { proto.write = write; } };
      Object.assign(globalThis, { computeFault: fault });
      proto.write = new Proxy(write, { apply(fn, socket, args) {
        if (Buffer.isBuffer(args[0]) && args[0].subarray(4).includes('"kind":"accepted"')) {
          fault.drops++; socket.destroy(); args.at(-1)(Error('Lost receipt')); return false;
        }
        return Reflect.apply(fn, socket, args);
      } });
    });
    await a.panel.getByText('Run on Mac', { exact: true }).click({ timeout: 5000 });
    await viWait(async () => expect((await b.view()).jobs).toHaveLength(1));
    const job = (await b.view()).jobs[0]!.id;
    await viWait(async () => expect((await a.view()).jobs[0]?.delivery).toBe('attempted'));
    await pc.app.close();
    expect(await host.app.evaluate(() => {
      const fault = (globalThis as unknown as { computeFault: { drops: number; restore(): void } }).computeFault;
      fault.restore(); return fault.drops;
    })).toBeGreaterThan(0);
    release.resolve();
    await viWait(async () => expect((await b.view()).jobs[0]?.controls).toContain('answer'));
    await pc.relaunch({ closed: true });
    await viWait(async () => expect((await a.view()).jobs[0]?.controls).toContain('answer'));
    const approval = (await a.view()).jobs[0]!.history.find(e => e.kind === 'approval');
    if (approval?.kind !== 'approval') throw Error('No approval');
    const answer = { kind: 'answer', job, approval: approval.approval, allow: true } as const;
    expect(approval.text).not.toContain(path.basename(host.dir));
    const race = await Promise.allSettled([a.view(answer), b.view(answer)]);
    expect(race.some(result => result.status === 'fulfilled')).toBe(true);
    await viWait(async () => expect((await b.view()).jobs[0]?.history.some(e => e.kind === 'decision')).toBe(true));
    await expect(b.view({ ...answer, allow: false })).rejects.toThrow();
    await viWait(async () => expect((await a.view()).jobs[0]?.history.some(e => e.kind === 'diff' && e.text.includes('after'))).toBe(true));
    await a.view({ kind: 'followUp', job, prompt: 'Continue original' });
    await viWait(async () => expect((await a.view()).jobs[0]?.history.some(e => e.text.includes('Follow-up complete'))).toBe(true));
    await a.view({ kind: 'stop', job });
    await viWait(async () => expect((await a.view()).jobs[0]?.state).toBe('stopped'));
    expect((await b.view()).jobs).toHaveLength(1);
    expect(host.model.turns.filter(t => !t.step && t.prompt.includes('Change example on the host.'))).toHaveLength(1);
    const history = (await a.view()).jobs[0]!.history;
    expect(history.filter(e => e.kind === 'decision')).toHaveLength(1);
    expect(history.findIndex(e => e.kind === 'diff')).toBeGreaterThan(history.findIndex(e => e.kind === 'approval'));
    expect(history.findIndex(e => e.text.includes('Follow-up complete'))).toBeGreaterThan(history.findIndex(e => e.kind === 'diff'));
    const grant = (await b.view()).peers[0]!.links[0]!.grant;
    await b.view({ kind: 'revoke', grant });
    await viWait(async () => {
      const state = await a.view();
      expect(state.jobs[0]?.connected).toBe(false);
      expect(state.machines[1]?.unavailable).toBeTruthy();
    });
    await expect(a.view({ kind: 'followUp', job, prompt: 'revoked' })).rejects.toThrow();
    if (relay) {
      expect(relay.bytes().length).toBeGreaterThan(0);
      expect(relay.bytes().includes('Change example on the host.')).toBe(false);
      expect(relay.bytes().includes('Follow-up complete')).toBe(false);
      await a.view({ kind: 'relay', enabled: false });
      expect((await a.view()).relay).toBe(false);
    }
    await b.view({ kind: 'hosting', enabled: false, cap: 1 });
    expect((await b.view()).port).toBeUndefined();
    expect(git(pc.project, 'status', '--porcelain')).toContain('README.md');
    expect(git(host.project, 'status', '--porcelain')).toBe('');
  } finally { release.resolve(); await host.close().finally(() => pc.close()); }
}, 180_000);

async function viWait(check: () => Promise<void>) {
  await vi.waitFor(check, { timeout: 20000, interval: 250 });
}
