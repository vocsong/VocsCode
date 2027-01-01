/**
 * Closing the real app while work is running: the question it asks, what each answer does, and what a
 * bot hears after the restart. Real Claude Code processes leave a real command running in the background.
 * Requires `npm run build` first; gated by VOCS_CODE_E2E_UI=1.
 */
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { BotJob } from '../src/shared/bots';
import { launchBotsApp, type BotsApp } from './support/bots-app';
import type { ModelAnswer, ModelTurn } from './support/scripted-model';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const shots = path.join(__dirname, 'artifacts');
const soon = { timeout: 45_000 };
const TITLE = 'Run the whole suite';
const CUT_OFF = 'It may not have finished';

let world: BotsApp | undefined;
/** The app's own process: on Windows Playwright only knows the shell it started it from. */
let pid = 0;
const alive = (): boolean => {
  try { return process.kill(pid, 0); } catch { return false; }
};
const exited = () => expect.poll(alive, soon).toBe(false);
/** A crash. Playwright would quit it politely, which this app asks about. */
const kill = async () => {
  if (alive()) process.kill(pid, 'SIGKILL');
  await exited();
};
/** The command in the background runs until this file is gone, wherever it ended up. */
const hold = () => path.join(world!.dir, 'hold');
/** The same for a command its turn waits for, if it is to have one, and what that leaves once it runs. */
const busy = () => path.join(world!.dir, 'busy');
const begun = () => path.join(world!.dir, 'begun');
let midTurn = false;
const there = (file: string) => fs.access(file).then(() => true, () => false);
afterEach(async ({ task }) => {
  if (world && task.result?.state === 'fail') {
    await world.win.screenshot({ path: path.join(shots, 'closing-failed.png'), timeout: 5000 }).catch(() => undefined);
    await fs.copyFile(path.join(world.dir, 'data', 'logs', 'main.log'), path.join(shots, 'closing-failed.log')).catch(() => undefined);
    await fs.copyFile(path.join(world.dir, 'data', 'bots.json'), path.join(shots, 'closing-failed-bots.json')).catch(() => undefined);
  }
  if (world) {
    await fs.rm(hold(), { force: true });
    await fs.rm(busy(), { force: true });
    await kill();
    // An orphaned command looks once a second.
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  await world?.close();
  world = undefined;
  midTurn = false;
});

const isBot = (turn: ModelTurn): boolean => turn.tools.includes('start_job');
/** Tells its job to go on when it hears that Vocs Code closed on it. */
function answer(turn: ModelTurn): ModelAnswer {
  if (!isBot(turn)) {
    if (turn.prompt.includes('Go on with the suite')) return { text: 'It had finished: all green.' };
    if (!turn.prompt.includes('Run every test')) return { text: 'Title' };
    if (turn.step === 1 && midTurn) return { calls: [{ tool: 'Bash', args: { command: `touch '${begun().replaceAll('\\', '/')}'; while [ -e '${busy().replaceAll('\\', '/')}' ]; do sleep 1; done`, description: 'The build' } }] };
    return turn.step === 0 ? { calls: [{ tool: 'Bash', args: { command: `while [ -e '${hold().replaceAll('\\', '/')}' ]; do sleep 1; done`, description: 'The whole suite', run_in_background: true } }] } : { text: 'The suite is running.' };
  }
  if (turn.step > 0) return { text: 'On it.' };
  if (turn.prompt.includes(CUT_OFF)) return { calls: [{ tool: 'message_job', args: { job: /job_[a-f0-9]{6}/.exec(turn.prompt)?.[0], text: 'Go on with the suite.' } }] };
  return turn.prompt.endsWith('Run the suite') ? { calls: [{ tool: 'start_job', args: { project: 'desktop', title: TITLE, brief: 'Run every test.' } }] } : { text: 'OK.' };
}

const job = async (): Promise<BotJob> => (await world!.invoke('bots:snapshot', undefined)).jobs[0]!;
const heard = (text: string): number => world!.model.turns.filter((turn) => isBot(turn) && turn.step === 0 && turn.prompt.includes(text)).length;
/** Every turn is over, the bots' own ones too, and stays so for a moment: until then they count as working. */
async function quiet(): Promise<void> {
  let since: number | undefined;
  await expect.poll(async () => {
    const idle = (await world!.invoke('sessions:list', undefined)).every((meta) => meta.status === 'idle' && !meta.queued);
    since = idle ? since ?? performance.now() : undefined;
    return since !== undefined && performance.now() - since > 1500;
  }, soon).toBe(true);
}
/** What pressing X does. */
const pressClose = () => world!.app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.close(); });
const question = () => world!.win.getByRole('dialog', { name: 'Close Vocs Code?' });
const shot = (name: string) => world!.win.screenshot({ path: path.join(shots, `closing-${name}.png`) });

/** A job that said its turn is over while its command runs on. `reported`: its bot has heard of that turn already. */
async function leaveRunning(reported: boolean): Promise<void> {
  world = await launchBotsApp({ answer, env: { VOCS_CODE_CLOSE_WARNING: '1' } });
  pid = await world.app.evaluate(() => process.pid);
  await fs.writeFile(hold(), '');
  await fs.writeFile(busy(), '');
  await fs.mkdir(shots, { recursive: true });
  const { win } = world;
  await win.getByRole('group', { name: 'Session list layout' }).getByRole('button', { name: 'Bots' }).click();
  await win.getByTestId('new-bot').click();
  const editor = win.getByRole('dialog', { name: 'New bot' });
  await editor.getByLabel('Name', { exact: true }).fill('Ada');
  await editor.getByRole('button', { name: 'Create bot' }).click();
  await editor.waitFor({ state: 'detached' });
  await win.locator('.composer-box textarea').fill('Run the suite');
  await win.getByRole('button', { name: 'Send', exact: true }).click();
  await expect.poll(async () => Object.values((await job())?.background ?? {}).flat().length, soon).toBe(1);
  if (!reported) return;
  // The app takes a command for a server once it has run for two minutes, and stops holding the news back for it.
  await world.app.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 3 * 60_000;
  });
  await expect.poll(() => heard('The suite is running.'), soon).toBe(1);
  await quiet();
}

async function relaunch(): Promise<void> {
  await exited();
  await world!.relaunch({ closed: true });
  pid = await world!.app.evaluate(() => process.pid);
}

/** Its bot hears once that the command was cut off, and the job looks at what is there before it goes on. */
async function expectTold(): Promise<void> {
  await relaunch();
  await expect.poll(() => heard(CUT_OFF), soon).toBe(1);
  const goesOn = () => world!.model.turns.find((turn) => !isBot(turn) && turn.prompt.includes('Go on with the suite'));
  await expect.poll(() => !!goesOn(), soon).toBe(true);
  expect(goesOn()!.prompt).toContain('check what is already done');
  await expect.poll(() => heard('all green'), soon).toBe(1);
}

describe.runIf(enabled)('electron e2e: closing with work running', () => {
  it('B-30, B-31: asks first, waits when told to, and a bot hears once what closing cut off', async () => {
    await leaveRunning(true);
    const { win } = world!;
    await pressClose();
    await question().waitFor();
    expect(await question().innerText()).toContain('1 job is still working. If you close now, it stops and can continue next time.');
    expect(await question().getByRole('listitem').allInnerTexts()).toEqual([TITLE]);
    expect(await win.evaluate(() => document.activeElement?.textContent)).toBe('Keep it open');
    await shot('question');
    await win.keyboard.press('Escape');
    await question().waitFor({ state: 'detached' });

    await pressClose();
    await question().getByRole('button', { name: 'Close when it is done' }).click();
    await win.getByRole('status').getByText(`Vocs Code closes when 1 job is done: “${TITLE}”.`).waitFor();
    await shot('waiting');
    await win.getByRole('button', { name: 'Keep it open' }).click();
    await win.getByText('Vocs Code closes when').waitFor({ state: 'detached' });
    expect(alive()).toBe(true);

    await pressClose();
    await question().getByRole('button', { name: 'Close anyway' }).click();
    await expectTold();

    // Nothing is running now, so it closes without a question, and nobody hears of it twice.
    await expect.poll(async () => (await world!.invoke('sessions:list', undefined)).every((meta) => !meta.ongoing?.length), soon).toBe(true);
    await quiet();
    await pressClose();
    await relaunch();
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect(heard(CUT_OFF)).toBe(1);
  }, 240_000);

  it('B-31: closes by itself once the work is done, when told to wait for it', async () => {
    await leaveRunning(false);
    await pressClose();
    await question().getByRole('button', { name: 'Close when it is done' }).click();
    await fs.rm(hold());
    // The job goes on from what the command brought, its bot from what the job reports, and then it is quiet.
    await expect.poll(alive, { timeout: 90_000, interval: 500 }).toBe(false);
    expect(heard('The suite is running.')).toBe(1);
  }, 180_000);

  it('B-30: a bot hears what a crash cut off', async () => {
    await leaveRunning(false);
    await kill();
    await expectTold();
  }, 180_000);

  it.each(['is closed anyway', 'crashes'])('B-30, B-31: a bot hears once of a turn and of a loop in the background when the app %s on both', async (how) => {
    midTurn = true;
    await leaveRunning(false);
    await expect.poll(() => there(begun()), soon).toBe(true);
    const status = async () => (await world!.invoke('sessions:list', undefined)).find((meta) => meta.bot?.role === 'job')?.status;
    expect(await status()).toBe('running');
    if (how === 'crashes') await kill();
    else {
      await pressClose();
      await question().waitFor();
      expect(await question().getByRole('listitem').allInnerTexts()).toContain(TITLE);
      await question().getByRole('button', { name: 'Close anyway' }).click();
    }
    await expectTold();
    const told = world!.model.turns.find((turn) => isBot(turn) && turn.prompt.includes(CUT_OFF))!.prompt;
    expect(told).toContain('Vocs Code closed while its session was working');
    expect(told).toContain('The whole suite');
    await quiet();
    await kill();
    await relaunch();
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect(heard(CUT_OFF), 'never twice').toBe(1);
  }, 240_000);

  it.runIf(process.platform === 'win32')('B-30, B-31: Windows shutting down is never asked about, and its bot hears of it after the restart', async () => {
    await leaveRunning(true);
    await pressClose();
    await question().waitFor();
    const handle = await world!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.getNativeWindowHandle().readBigUInt64LE().toString());
    // What Windows sends each window when it shuts down: whether it may, and that it does.
    const script = `$user = Add-Type -PassThru -Name User -Namespace Win -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, IntPtr l);'
      [string]$user::SendMessage([IntPtr]${handle}, 0x11, [IntPtr]0, [IntPtr]0)
      [void]$user::SendMessage([IntPtr]${handle}, 0x16, [IntPtr]1, [IntPtr]0)`;
    expect(execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim(), 'Windows may go on').toBe('1');
    // Windows ends it from here; Playwright's hold on it would only get in the way.
    await expect.poll(async () => fs.readFile(path.join(world!.dir, 'data', 'logs', 'main.log'), 'utf8'), soon).toContain('the system is ending the app');
    await kill();
    await expectTold();
  }, 180_000);

  it('leaves no app open when the test run that started it is cut off', async () => {
    const run = spawn(process.execPath, [path.join(__dirname, 'fixtures', 'cut-off-run.mjs')], { stdio: ['ignore', 'pipe', 'inherit'] });
    const gone = once(run, 'exit');
    try {
      const [line] = await once(run.stdout, 'data') as [Buffer];
      const { app, dir } = JSON.parse(line.toString()) as { app: number; dir: string };
      pid = app;
      expect(alive()).toBe(true);
      // What a time limit does on Windows: no signal it could answer, no clean-up.
      run.kill('SIGKILL');
      await gone;
      await exited();
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } finally {
      run.kill('SIGKILL');
      if (pid) await kill();
    }
  }, 120_000);
});
