/**
 * End-to-end flow for the Processes panel against the built app and the real OS process table:
 * a process an earlier run left behind (seeded in the saved list) is found on launch, badged on the
 * tab before it is opened, listed as left behind with the session it belonged to, and ended from
 * the panel; a shell opened in the session's terminal is listed under that session and ending its
 * row really ends it; a process Start-Processed through a launcher that exits at once stays the
 * session's (flagged detached) and is ended from its row. No harness and no provider key is involved. Requires `npm run build`; gated
 * by VOCS_CODE_E2E_UI=1.
 */
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { createProcessSource } from '../src/main/process-snapshot';
import { classifySessionOngoingProcesses, isBuilderSupervisor } from '../src/shared/processes';
import type { SessionMeta } from '../src/shared/types';
import { isolatedEnv, seedSettings } from './e2e-ui';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
let app: ElectronApplication | null = null;
let leftover: number | null = null;
let detached: number | null = null;
let builder: number | null = null;
let builderPidFile: string | null = null;
let portableBuilderDir: string | undefined;

afterAll(async () => {
  await app?.close().catch(() => undefined);
  if (!builder && builderPidFile) builder = Number(await fs.readFile(builderPidFile, 'utf8').catch(() => '')) || null;
  const portablePid = portableBuilderDir && Number(await fs.readFile(path.join(portableBuilderDir, 'builder.pid'), 'utf8').catch(() => ''));
  for (const pid of [leftover, detached, builder, portablePid]) {
    if (!pid) continue;
    try {
      process.kill(pid);
    } catch {
      /* already ended, as the suite expects */
    }
  }
  if (portableBuilderDir) await fs.rm(portableBuilderDir, { recursive: true, force: true }).catch(() => undefined);
});

/** Match builders.mjs's platform-specific processSnapshot identity query. */
async function builderProcessIdentity(pid: number): Promise<{ token: string; stale: string }> {
  if (process.platform === 'win32') {
    const ticks = BigInt(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CreationDate.ToUniversalTime().Ticks`], { encoding: 'utf8', timeout: 20_000 }).trim());
    return { token: `windows:${ticks}`, stale: `windows:${ticks - 600_000_000n}` };
  }
  if (process.platform === 'linux') {
    const boot = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const ticks = BigInt(stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19] ?? '');
    const hz = BigInt(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 5000 }).trim());
    return { token: `linux:${boot}:${ticks}`, stale: `linux:${boot}:${ticks - hz * 60n}` };
  }
  const start = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 5000 }).trim();
  const stale = new Date(Date.parse(start) - 60_000).toString().replace(/^(\w+) (\w+) (\d+) (\d+) (\S+).*$/, '$1 $2 $3 $5 $4');
  return { token: `posix:${start}`, stale: `posix:${stale}` };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function stopFixtureProcesses(pids: (number | undefined)[]): void {
  const errors: unknown[] = [];
  for (const pid of pids) {
    if (!pid || !Number.isSafeInteger(pid) || pid <= 1 || !alive(pid)) continue;
    try {
      process.kill(pid);
    } catch (error) {
      if (alive(pid)) errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Could not clean up BA-9 processes');
}

async function readFixtureJson<T>(file: string): Promise<T | undefined> {
  try {
    const text = await fs.readFile(file, 'utf8');
    // builders.mjs reserves the status path with an empty file before publishing its record.
    return text ? JSON.parse(text) as T : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

describe.runIf(enabled)('electron e2e: processes', () => {
  it('BA-9: badges a merged Lead from a real terminal Builder until it exits', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-code-e2e-ba9-'));
    const project = path.join(tmp, 'project');
    const userData = path.join(tmp, 'userData');
    const sessionId = 's_ba9_lead';
    const run = 'ba9';
    const id = 'b1';
    const slice = 'S4';
    const branch = 'builder/ba9';
    const label = `${slice} · ${branch}`;
    const state = path.join(project, '.vocs-code', 'playbooks');
    const statusFile = path.join(state, 'builders', run, `${id}.json`);
    const markerFile = path.join(state, 'marker.json');
    const releaseFile = path.join(state, 'release');
    const fixture = path.join(state, 'builder.mjs');
    const brief = path.join(state, 'brief.md');
    const log = path.join(state, 'builder.log');
    const readStatus = () => readFixtureJson<{
      pid: number; leadSession?: string; leadCwd?: string; processStartedAt?: number; status: string;
    }>(statusFile);
    const readMarker = () => readFixtureJson<{ pid: number; sessionId?: string }>(markerFile);
    const isWin = process.platform === 'win32';
    const quote = (arg: string) => isWin ? `"${arg}"` : `'${arg.replaceAll("'", "'\\''")}'`;
    const launch = () => electron.launch({
      executablePath: require('electron') as string,
      args: [path.join(root, 'out', 'main', 'index.js')],
      env: isolatedEnv(userData, { VOCS_CODE_SESSION_ID: 'spoofed-parent' }),
      timeout: 60_000
    });
    const leadRow = (win: Page) => win.locator(`[data-testid="session-row"][data-session-id="${sessionId}"]`);
    let desktop: ElectronApplication | undefined;
    try {
      await fs.mkdir(state, { recursive: true });
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: project, timeout: 5000 });
      await fs.mkdir(path.join(userData, 'sessions', sessionId), { recursive: true });
      await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { terminal: { shell: isWin ? 'cmd' : 'bash' } }));
      await fs.writeFile(path.join(userData, 'sessions', sessionId, 'transcript.jsonl'), '');
      await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([{
        id: sessionId, title: 'BA-9 merged Lead', createdAt: Date.now(), updatedAt: Date.now(), cwd: project, status: 'merged',
        config: { harness: 'native', projectRoot: project, permissionMode: 'ask' }, harnessRef: {},
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }, queued: 0
      } satisfies SessionMeta]));
      await fs.writeFile(brief, 'BA-9 fixture\n');
      await fs.writeFile(fixture, `
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
const marker = ${JSON.stringify(markerFile)};
writeFileSync(marker + '.tmp', JSON.stringify({ pid: process.pid, sessionId: process.env.VOCS_CODE_SESSION_ID }));
renameSync(marker + '.tmp', marker);
const deadline = Date.now() + 90_000;
while (!existsSync(${JSON.stringify(releaseFile)})) {
  if (!existsSync(marker)) throw new Error('BA-9 fixture was cleaned up');
  if (Date.now() >= deadline) throw new Error('BA-9 Builder timed out waiting for release');
  await setTimeout(100);
}
const file = process.env.VOCS_BUILDER_STATUS;
const record = JSON.parse(readFileSync(file, 'utf8'));
writeFileSync(file + '.tmp', JSON.stringify({ ...record, status: 'done', endedAt: new Date().toISOString(), summary: 'BA-9 released' }));
renameSync(file + '.tmp', file);
`);

      desktop = await launch();
      const win = await desktop.firstWindow({ timeout: 30_000 });
      const parentSessionId = await desktop.evaluate(() => process.env.VOCS_CODE_SESSION_ID);
      const row = leadRow(win);
      const pill = row.getByTestId('session-ongoing-status');
      await row.locator('.session-status', { hasText: /^Merged$/ }).waitFor({ timeout: 20_000 });
      await row.click({ timeout: 10_000 });
      await win.locator('.panel-tab:has-text("Terminal")').click({ timeout: 10_000 });
      // Opening the Terminal panel starts a shell for the selected session.
      await win.locator('.xterm-helper-textarea').waitFor({ state: 'attached', timeout: 20_000 });
      const terminalId = await win.evaluate(async (sid) =>
        (await window.harness.invoke('terminal:list', undefined)).find((term) => term.sessionId === sid)?.id, sessionId);
      if (!terminalId) throw new Error('BA-9 terminal tab did not open for the Lead');

      const script = path.join(root, 'node_modules', 'vstack', 'skills', 'vcore', 'scripts', 'builders.mjs');
      const command = [process.execPath, script, 'start', '--state', state, '--run', run, '--id', id,
        '--slice', slice, '--worktree', project, '--branch', branch, '--base', 'main', '--harness', 'native',
        '--model', 'fixture', '--thinking', 'none', '--estimate', '2', '--brief', brief, '--log', log,
        '--', process.execPath, fixture].map(quote).join(' ');
      // This is the xterm input IPC for the actual session PTY; the command supplies no session id.
      await win.evaluate(({ terminalId, data }) => window.harness.invoke('terminal:input', { terminalId, data }),
        { terminalId, data: `${command}\r` });
      await expect.poll(readStatus, { timeout: 25_000, message: 'builders.mjs start must publish the status record' }).toBeDefined();
      const status = await readStatus();
      if (!status) throw new Error('BA-9 status record disappeared');
      expect(status.leadSession, 'builders.mjs must record the Lead ID injected into the PTY').toBe(sessionId);
      // A correctly injected PTY id could otherwise mask a broken startup scrub.
      expect(parentSessionId, 'Electron main must scrub the spoofed parent ID').toBeUndefined();
      expect(path.resolve(status.leadCwd ?? '')).toBe(path.resolve(project));
      expect(Number.isFinite(status.processStartedAt), 'the supervisor creation time must be recorded in epoch milliseconds').toBe(true);
      expect(status.processStartedAt).toBeGreaterThan(0);
      expect(status.status).toBe('running');
      await expect.poll(readMarker, { timeout: 10_000 }).toBeDefined();
      const marker = await readMarker();
      if (!marker) throw new Error('BA-9 Builder did not record its PID');
      expect(marker.sessionId, 'the Builder child must not inherit the Lead ID').toBeUndefined();
      expect(alive(marker.pid)).toBe(true);

      const builders = (page: Page) => page.evaluate(async (sid) => {
        const lead = (await window.harness.invoke('sessions:list', undefined)).find((session) => session.id === sid);
        if (!lead) throw new Error(`Missing Lead ${sid}`);
        return (lead.ongoing ?? []).filter((item) => item.kind === 'builder');
      }, sessionId);
      const expected = [{ id: `builder:${run}/${id}`, kind: 'builder', label, detail: 'running', startedAt: expect.any(Number) }];
      await expect.poll(() => builders(win), { timeout: 30_000 }).toEqual(expected);
      expect(Number.isFinite((await builders(win))[0]?.startedAt)).toBe(true);
      await expect.poll(() => pill.textContent({ timeout: 500 }).catch(() => null), { timeout: 10_000 }).toBe('1 builder');
      await win.getByTestId('ongoing-autonomous').getByText(label, { exact: true }).waitFor({ timeout: 10_000 });
      await win.screenshot({ path: path.join(root, 'tests', 'artifacts', 'processes-ba9-running.png'), timeout: 5_000 });

      // A restart ends the PTY attribution. Even if the supervisor is recovered in processes:list,
      // it is a previous-run leftover, excluded from the sidebar's Windows ProcessSummary fallback.
      await win.locator('.term-tab .term-tab-close').click({ timeout: 10_000 });
      await desktop.close();
      desktop = await launch();
      const restarted = await desktop.firstWindow({ timeout: 20_000 });
      const restartedRow = leadRow(restarted);
      const restartedPill = restartedRow.getByTestId('session-ongoing-status');
      await expect.poll(() => builders(restarted), { timeout: 25_000 }).toEqual(expected);
      const tracked = await restarted.evaluate(() => window.harness.invoke('processes:list', undefined));
      expect(tracked.error).toBeUndefined();
      expect(tracked.processes.some((p) => p.pid === status.pid && p.owner.sessionId === sessionId && !p.previousRun)).toBe(false);
      expect((classifySessionOngoingProcesses(tracked.processes)[sessionId] ?? []).filter(isBuilderSupervisor)).toEqual([]);
      expect(await restartedPill.textContent({ timeout: 10_000 })).toBe('1 builder');
      expect(alive(status.pid)).toBe(true);
      expect(alive(marker.pid)).toBe(true);

      await fs.writeFile(releaseFile, 'release\n');
      await expect.poll(async () => (await readStatus())?.status, { timeout: 10_000 }).toBe('done');
      await expect.poll(() => alive(marker.pid) || alive(status.pid), { timeout: 10_000 }).toBe(false);
      await expect.poll(() => builders(restarted), { timeout: 25_000 }).toEqual([]);
      await expect.poll(() => restartedPill.count(), { timeout: 10_000 }).toBe(0);
      expect(await restartedRow.locator('.session-status').textContent({ timeout: 10_000 })).toBe('Merged');
    } finally {
      try {
        // Release first so a just-spawned child can finish even if the test never saw its marker.
        await fs.writeFile(releaseFile, 'release\n').catch(() => undefined);
        await desktop?.close();
      } finally {
        const supervisor = await readStatus().catch(() => undefined);
        const child = await readMarker().catch(() => undefined);
        try {
          stopFixtureProcesses([supervisor?.pid, child?.pid]);
        } finally {
          await fs.rm(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        }
      }
    }
  }, 240_000);

  it('shows Builder status activity for a merged Lead without a session-owned process', async () => {
    const tmp = portableBuilderDir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-code-e2e-portable-builder-'));
    const project = path.join(tmp, 'project');
    const userData = path.join(tmp, 'userData');
    const id = 's_portable_builder';
    const dir = path.join(project, '.vocs-code', 'playbooks', 'builders', 'run');
    await fs.mkdir(dir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: project, timeout: 5000 });
    await fs.mkdir(path.join(userData, 'sessions', id), { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    await fs.writeFile(path.join(userData, 'sessions', id, 'transcript.jsonl'), '');
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([{
      id, title: 'Portable Builder Lead', createdAt: Date.now(), updatedAt: Date.now(), cwd: project, status: 'merged',
      config: { harness: 'native', projectRoot: project, permissionMode: 'ask' }, harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }, queued: 0
    } satisfies SessionMeta]));

    // Not launched by the app and not named like a supervisor: only the status file can badge the Lead.
    const startedAt = new Date().toISOString();
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 180_000)'], { stdio: 'ignore' });
    const pid = child.pid;
    if (!pid) throw new Error('Could not start the test Builder');
    await fs.writeFile(path.join(tmp, 'builder.pid'), String(pid));
    child.unref();
    const { token, stale } = await builderProcessIdentity(pid);
    const record = { id: 'live', leadSession: id, status: 'running', pid, processStartTime: token, startedAt, slice: 'S3', branch: 'builder/portable' };
    await fs.writeFile(path.join(dir, 'stale.json'), JSON.stringify({ ...record, id: 'stale', processStartTime: stale }));
    await fs.writeFile(path.join(dir, 'live.json'), JSON.stringify(record));

    const packaged = process.env.HARNESS_E2E_EXE;
    const desktop = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js')],
      env: isolatedEnv(userData),
      timeout: 60_000
    });
    try {
      const win = await desktop.firstWindow();
      const row = win.locator(`[data-testid="session-row"][data-session-id="${id}"]`);
      const pill = row.getByTestId('session-ongoing-status');
      await pill.waitFor({ timeout: 60_000 });
      expect(await pill.textContent()).toBe('1 builder');
      const tracked = await win.evaluate(() => window.harness.invoke('processes:list', undefined));
      expect(tracked.error).toBeUndefined();
      expect(tracked.processes.some((p) => p.pid === pid && p.owner.sessionId === id)).toBe(false);
      expect(alive(pid)).toBe(true);
      await fs.writeFile(path.join(dir, 'live.json'), JSON.stringify({ ...record, status: 'done' }));
      await row.locator('.session-status', { hasText: /merged/i }).waitFor({ timeout: 30_000 });
      expect(await pill.count()).toBe(0);
      expect(alive(pid)).toBe(true);
    } finally {
      await desktop.close();
    }
  }, 150_000);

  it('finds what an earlier run left behind, tracks a session terminal, and ends both', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-code-e2e-processes-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    const id = 's_processes';
    const session = {
      id,
      title: 'Nightly batch',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      config: { harness: 'pi', projectRoot: project, permissionMode: 'ask' },
      cwd: project,
      // Parked on a merged PR, like a lead that goes on to run playbook builders after landing one.
      status: 'merged',
      harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 },
      queued: 0
    } as SessionMeta;
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    await fs.mkdir(path.join(userData, 'sessions', id), { recursive: true });
    await fs.writeFile(path.join(userData, 'sessions', id, 'transcript.jsonl'), '');

    // A long-running job an earlier run started and never stopped. It is recorded in the saved
    // list the way the tracker saves it: by PID and the OS's own creation time.
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'vocs-e2e-leftover'], { detached: true, stdio: 'ignore' });
    child.unref();
    await new Promise((resolve) => child.once('spawn', resolve));
    leftover = child.pid!;
    const reader = createProcessSource(path.join(root, 'resources', 'processes', 'windows-process-snapshot.ps1'));
    const seen = (await reader.snapshot()).find((p) => p.pid === leftover);
    const command = process.platform === 'win32' ? (await reader.commandLines([leftover])).get(leftover) : seen?.command;
    reader.close();
    expect(seen?.startedAt, 'the reader sees the seeded process').toBeGreaterThan(0);
    await fs.writeFile(
      path.join(userData, 'processes.json'),
      JSON.stringify({ version: 1, savedAt: Date.now(), processes: [{ pid: leftover, ppid: seen!.ppid, startedAt: seen!.startedAt, name: seen!.name, command, owner: { sessionId: id } }] })
    );

    const packaged = process.env.HARNESS_E2E_EXE;
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js')],
      env: isolatedEnv(userData),
      timeout: 60_000
    });
    const win: Page = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await win.locator('[data-testid="session-row"]').first().click();

    // The background sample finds the leftover and badges the tab before anyone opens it.
    const badge = win.getByTestId('processes-orphaned-count');
    await badge.waitFor({ timeout: 120_000 });
    expect(await badge.innerText()).toBe('1');

    await win.getByTestId('panel-bottom-processes').click();
    await win.getByTestId('processes-tab').waitFor({ timeout: 30_000 });
    const leftBehind = win.getByTestId('process-group-orphaned');
    const leftoverRow = leftBehind.locator(`[data-testid="process-row"][data-pid="${leftover}"]`);
    await leftoverRow.waitFor({ timeout: 30_000 });
    expect(await leftoverRow.innerText()).toContain('earlier run');
    expect(await leftoverRow.locator('.session-label').textContent()).toBe('Pi project | Nightly batch');

    // A shell opened in the session's terminal is the app's process, listed under that session.
    await win.click('.panel-tab:has-text("Terminal")');
    // The tab may open a shell by itself; open one only if it did not.
    await win.waitForSelector('.term-tab', { timeout: 5_000 }).catch(() => win.getByRole('button', { name: 'New terminal' }).first().click());
    await win.waitForSelector('.term-tab', { timeout: 20_000 });
    const tabs = await win.locator('.term-tab').count();
    const sessionGroup = win.getByTestId('process-group-session');
    const shellRows = sessionGroup.locator('[data-testid="process-row"]', { hasText: /Terminal · / });
    // One row per open shell, each named for its tab.
    await expect.poll(async () => shellRows.count(), { timeout: 30_000 }).toBe(tabs);
    const shellRow = shellRows.first();
    expect(await sessionGroup.locator('.process-group-title .session-label').textContent()).toBe('Pi project | Nightly batch');
    const shellPid = Number(await shellRow.getAttribute('data-pid'));
    expect(alive(shellPid)).toBe(true);

    // "Run it in its own window": a short-lived PowerShell Start-Processes a hidden process and
    // exits, so the process's parent is dead before any sample can see it. The shell was put into
    // the session's process Job when it was first sampled, so the launch is still the session's.
    const marker = `vocs-e2e-detached-${Date.now()}`;
    await win.fill('.composer textarea', `!powershell -NoProfile -Command "Start-Process powershell -WindowStyle Hidden -ArgumentList '-NoProfile','-Command','Start-Sleep 120 # ${marker}'"`);
    await win.press('.composer textarea', 'Enter');
    const detachedRow = sessionGroup.locator(`[data-testid="process-row"][title*="${marker}"]`);
    await detachedRow.waitFor({ timeout: 30_000 });
    expect(await detachedRow.getByTestId('process-detached').innerText()).toBe('detached');
    // The idle transcript surfaces the detached session process inline so it cannot go unnoticed.
    const ongoingProcs = win.getByTestId('ongoing-processes');
    await ongoingProcs.waitFor({ timeout: 30_000 });
    expect(await ongoingProcs.innerText()).toContain('detached');
    expect(await win.getByTestId('process-group-orphaned').locator(`[title*="${marker}"]`).count(), 'not left behind: it is the session\'s').toBe(0);
    detached = Number(await detachedRow.getAttribute('data-pid'));
    expect(alive(detached)).toBe(true);
    // A plain lingering job does not hide that the branch merged.
    const row = win.locator(`[data-testid="session-row"][data-session-id="${id}"]`);
    expect(await row.locator('.session-status').innerText()).toMatch(/merged/i);
    if (process.platform === 'win32') {
      // Read the same list that backs the End control, without targeting any system process.
      const tracked = await win.evaluate(() => window.harness.invoke('processes:list', undefined));
      expect(tracked.error).toBeUndefined();
      expect(tracked.processes.find((p) => p.pid === detached)?.startedAt).toBeGreaterThan(0);
      expect(tracked.processes.filter((p) => p.startedAt <= 0 || /^(csrss|winlogon)\.exe$/i.test(p.name))).toEqual([]);
    }
    await detachedRow.getByTestId('process-end').click();
    await expect.poll(() => alive(detached!), { timeout: 20_000 }).toBe(false);
    await expect.poll(async () => detachedRow.count(), { timeout: 20_000 }).toBe(0);
    await expect.poll(async () => ongoingProcs.count(), { timeout: 20_000 }).toBe(0);

    // A detached playbook builder supervisor is live agent work: the row names it over the merged
    // label and the header counts it as running, until it ends.
    const supervisor = path.join(tmp, 'builders.mjs');
    // It records its own PID first, so afterAll can end it even if a step below fails.
    builderPidFile = path.join(tmp, 'builder.pid');
    await fs.writeFile(supervisor, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(builderPidFile)}, String(process.pid));\nsetTimeout(() => {}, 120_000);\n`);
    // Start-Process joins its arguments without quoting them, so a path with a space needs its own
    // quotes. [char]34 is that quote, written so that no shell in between can read it as its own.
    const psString = (text: string) => `'${text.replaceAll("'", "''")}'`;
    await win.fill('.composer textarea', `!powershell -NoProfile -Command "Start-Process ${psString(process.execPath)} -WindowStyle Hidden -ArgumentList ([char]34 + ${psString(supervisor)} + [char]34),'_supervise'"`);
    await win.press('.composer textarea', 'Enter');
    const builderPill = row.getByTestId('session-ongoing-status');
    await builderPill.waitFor({ timeout: 30_000 });
    expect(await builderPill.innerText()).toMatch(/1 builder/i);
    expect(await win.locator('.sidebar-status').innerText()).toContain('1 running');
    expect(await row.getAttribute('data-ongoing')).toBe('true');
    await win.screenshot({ path: path.join(root, 'tests', 'artifacts', 'processes-builder-row-standard.png') });
    // Zen's rail hides the pill and pulses the row's pin from data-ongoing instead.
    await win.evaluate(() => window.harness.invoke('settings:update', { uiMode: 'zen' }));
    await expect.poll(() => win.evaluate(() => document.documentElement.getAttribute('data-ui'))).toBe('zen');
    expect(await row.getAttribute('data-ongoing')).toBe('true');
    await win.screenshot({ path: path.join(root, 'tests', 'artifacts', 'processes-builder-row-zen.png') });
    await win.evaluate(() => window.harness.invoke('settings:update', { uiMode: 'standard' }));
    await expect.poll(() => win.evaluate(() => document.documentElement.getAttribute('data-ui'))).toBe('standard');
    const builderRow = sessionGroup.locator('[data-testid="process-row"]', { hasText: 'builders.mjs' });
    await builderRow.waitFor({ timeout: 30_000 });
    builder = Number(await builderRow.getAttribute('data-pid'));
    await builderRow.getByTestId('process-end').click();
    await expect.poll(() => alive(builder!), { timeout: 20_000 }).toBe(false);
    await expect.poll(async () => builderPill.count(), { timeout: 20_000 }).toBe(0);
    expect(await row.locator('.session-status').innerText()).toMatch(/merged/i);

    // Ending the row ends the real shell, and the row goes with it.
    await shellRow.getByTestId('process-end').click();
    await expect.poll(() => alive(shellPid), { timeout: 20_000 }).toBe(false);
    await expect.poll(async () => win.locator(`[data-testid="process-row"][data-pid="${shellPid}"]`).count(), { timeout: 20_000 }).toBe(0);

    // Ending the left-behind group takes a confirming second click, then ends the real process.
    const endAll = win.getByTestId('process-group-end-orphaned');
    await endAll.click();
    expect(alive(leftover)).toBe(true);
    await expect.poll(async () => endAll.innerText()).toBe('Confirm');
    await endAll.click();
    await expect.poll(() => alive(leftover!), { timeout: 20_000 }).toBe(false);
    await expect.poll(async () => win.getByTestId('process-group-orphaned').count(), { timeout: 20_000 }).toBe(0);
    await expect.poll(async () => badge.count(), { timeout: 30_000 }).toBe(0);

    await app.close();
    app = null;
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }, 300_000);
});
