/**
 * Bots in the real app. Real Claude Code processes answer from a scripted model, their work goes to
 * a real worktree and a bare remote, and a stand-in for the GitHub CLI serves the pull requests.
 * Set VOCS_CODE_E2E_BOTS_HARNESS=pi to run the first journey on an installed Pi instead.
 * Requires `npm run build` first; gated by VOCS_CODE_E2E_UI=1.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { afterEach, describe, expect, it } from 'vitest';
import type { BotJob } from '../src/shared/bots';
import { RUNNER_WINDOW } from './e2e-ui';
import { git, launchBotsApp, there, type BotsApp, type BotsAppOptions } from './support/bots-app';
import type { ModelAnswer, ModelTurn } from './support/scripted-model';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const pi = process.env.VOCS_CODE_E2E_BOTS_HARNESS === 'pi';
const shots = path.join(__dirname, 'artifacts');
const soon = { timeout: 45_000 };

let world: BotsApp | undefined;
afterEach(async ({ task }) => {
  if (world && task.result?.state === 'fail') {
    await world.win.screenshot({ path: path.join(shots, 'bots-failed.png') }).catch(() => undefined);
    await fs.copyFile(path.join(world.dir, 'data', 'logs', 'main.log'), path.join(shots, 'bots-failed.log')).catch(() => undefined);
  }
  await world?.close();
  world = undefined;
});

async function open(options: BotsAppOptions): Promise<BotsApp & { shot(name: string): Promise<void> }> {
  world = await launchBotsApp(options);
  await fs.mkdir(shots, { recursive: true });
  return Object.assign(world, { shot: async (name: string) => { await world!.win.screenshot({ path: path.join(shots, `bots-${name}.png`) }); } });
}

const isBot = (turn: ModelTurn): boolean => turn.tools.includes('start_job');
const told = (turn: ModelTurn, ...words: string[]): boolean => turn.prompt.includes('Updates from Vocs Code') && words.every((word) => turn.prompt.includes(word));
const jobIn = (text: string): string => /job_[a-f0-9]{6}/.exec(text)?.[0] ?? 'job_missing';
/** What a coding agent does with a brief: change a file, push it, open a pull request and report. */
const fix = (turn: ModelTurn, file: string, text: string, title: string): ModelAnswer => turn.step === 0
  ? { text: 'Found it.', calls: [{ tool: turn.tools.includes('Bash') ? 'Bash' : 'bash', args: { description: 'Fix, push and open a pull request', command: `printf '${text}\\n' > ${file} && git add -A && git commit -qm '${title}' && git push -q -u origin HEAD && gh pr create --title '${title}' --body 'Checked by hand.'` } }] }
  : { text: `Done: ${title}. ${/https:\/\/github\.com\/\S+/.exec(turn.results.join(' '))?.[0] ?? 'No pull request.'}` };

const say = async (win: Page, text: string): Promise<void> => {
  await win.locator('.composer-box textarea').fill(text);
  await win.getByRole('button', { name: 'Send', exact: true }).click();
};
const tab = (win: Page, name: string) => win.getByRole('group', { name: 'Session list layout' }).getByRole('button', { name });
const jobs = (): Promise<BotJob[]> => world!.invoke('bots:snapshot', undefined).then((state) => state.jobs);
const worktrees = (): number => git(world!.project, 'worktree', 'list', '--porcelain').split('\n').filter((line) => line.startsWith('worktree ')).length;

async function makeBot(win: Page, name: string, role = ''): Promise<void> {
  await win.getByTestId('new-bot').click();
  const editor = win.getByRole('dialog', { name: 'New bot' });
  await editor.getByLabel('Name', { exact: true }).fill(name);
  if (role) await editor.getByLabel(/What is it for/).fill(role);
  await editor.getByRole('button', { name: 'Create bot' }).click();
  await editor.waitFor({ state: 'detached' });
  await win.getByTestId('session-title').and(win.getByText(name, { exact: true })).waitFor();
}

describe.runIf(enabled)('electron e2e: bots', () => {
  it('B-01, B-02, B-05, B-07, B-11, B-14: takes a request from the chat to a merged pull request and cleans up after itself', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { win, shot } = await open({
      files: { 'sidebar.ts': 'export const redrawOnFocus = true;\n' },
      // Tool search on, as it is on Claude's own API: the bot's tools must be in the prompt all the same.
      env: { ENABLE_TOOL_SEARCH: 'true' },
      ...(pi ? { harness: 'pi' as const } : {}),
      answer: async (turn) => {
        if (!isBot(turn)) {
          if (!turn.prompt.includes('Find out why the sidebar flickers')) return { text: 'Sidebar flicker' };
          await held;
          return fix(turn, 'sidebar.ts', 'export const redrawOnFocus = false;', 'Stop redrawing the sidebar on focus');
        }
        if (turn.prompt.includes('was merged')) return { text: 'Merged and cleaned up.' };
        if (told(turn, 'github.com')) {
          return turn.step === 0 ? { calls: [{ tool: 'request_merge', args: { job: jobIn(turn.prompt), summary: 'The sidebar no longer redraws when the window gets focus.' } }] }
            : { text: 'The flicker is fixed. It needs your go-ahead to merge.' };
        }
        if (turn.prompt.includes('The sidebar flickers')) {
          return turn.step === 0 ? { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Stop the sidebar flicker', brief: 'Find out why the sidebar flickers when the window gets focus, fix it and open a pull request.', effort: 'high' } }] }
            : { text: 'On it. I’ll come back when there’s something to look at.' };
        }
        return { text: 'OK.' };
      }
    });

    await tab(win, 'Bots').click();
    await win.getByText('A bot is a teammate for one area of your work.').waitFor();
    // Every list keeps its whole name beside the others.
    expect(await win.locator('.sidebar-viewswitch .segment-label').evaluateAll((labels) => labels.map((label) => [label.textContent, label.scrollWidth <= label.clientWidth]))).toEqual([['Projects', true], ['Recent', true], ['Bots', true]]);
    await shot('empty');
    await makeBot(win, 'Desktop Dev', 'Looks after the desktop app. Prefers small pull requests with tests.');
    await win.getByTestId('bot-jobs').waitFor();
    const start = world!.model.turns.length;
    expect(start, 'a new bot runs nothing until it is written to').toBe(0);

    await say(win, 'The sidebar flickers when the window gets focus. Fix it, and think hard about why.');
    const card = win.locator('.transcript').getByTestId('bot-job');
    await card.and(win.locator('[data-status="working"]')).waitFor(soon);
    const [job] = await jobs();
    const session = await world!.invoke('sessions:get', { id: job!.sessionIds[0]! });
    expect(session).toMatchObject({ bot: { role: 'job', jobId: job!.id }, config: { effort: 'high', permissionMode: 'full-auto', harness: pi ? 'pi' : 'claude' }, cwd: job!.worktree!.path });
    expect(await there(job!.worktree!.path)).toBe(true);
    expect(worktrees()).toBe(2);
    await shot('working');
    for (const name of ['Recent', 'Projects']) {
      await tab(win, name).click();
      await win.getByText('No sessions yet. Create one to start.').waitFor();
    }
    await tab(win, 'Bots').click();

    release();
    const merge = win.getByRole('button', { name: 'Confirm squash and merge' });
    await merge.waitFor(soon);
    await card.and(win.locator('[data-status="needs-you"]')).waitFor(soon);
    await win.getByText('It needs your go-ahead to merge.').waitFor(soon);
    await win.getByTestId('bot-row').getByText('Needs you: Stop the sidebar flicker').waitFor();
    expect(git(world!.project, 'ls-remote', 'origin', 'main'), 'nothing merges without a click').toContain(git(world!.project, 'rev-parse', 'main'));
    await shot('merge');

    await merge.click();
    await card.and(win.locator('[data-status="done"]')).waitFor(soon);
    await win.getByText('Merged and cleaned up.', { exact: true }).waitFor(soon);
    expect((await world!.github()).prs).toMatchObject([{ state: 'MERGED' }]);
    expect(await there(job!.worktree!.path)).toBe(false);
    expect(worktrees()).toBe(1);
    expect(git(world!.project, 'branch', '--list', job!.worktree!.branch)).toBe('');
    expect(await world!.invoke('sessions:get', { id: session!.id })).toMatchObject({ archived: true });
    await shot('done');
    // One wake for the finished work and one for the merge, however many events stood behind them.
    expect(world!.model.turns.filter((turn) => isBot(turn) && turn.step === 0 && turn.prompt.includes('Updates from Vocs Code'))).toHaveLength(2);
    expect(await win.getByTestId('bot-update').count()).toBe(2);

    await win.getByRole('button', { name: 'Memory', exact: true }).click();
    await win.getByLabel('Add a memory').fill('Ask before touching the updater.');
    await win.getByRole('button', { name: 'Add', exact: true }).click();
    await win.getByTestId('bot-memory-row').waitFor();
    const before = world!.model.turns.length;
    await world!.relaunch();
    const again = world!.win;
    await again.getByTestId('bot-row').getByText('Desktop Dev').click();
    await again.getByText('Merged and cleaned up.', { exact: true }).waitFor();
    await again.getByRole('button', { name: 'Memory', exact: true }).click();
    expect(await again.getByTestId('bot-memory-row').locator('textarea').inputValue()).toBe('Ask before touching the updater.');
    expect(world!.model.turns.length, 'opening a bot runs nothing').toBe(before);
    await say(again, 'Thanks');
    await again.getByText('OK.', { exact: true }).waitFor(soon);
    expect(world!.model.turns.at(-1)!.system).toContain('Ask before touching the updater.');
  }, 240_000);
});
void RUNNER_WINDOW;
