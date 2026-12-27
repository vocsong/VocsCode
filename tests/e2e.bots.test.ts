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

/** Writing a file and running a command, which a conversation may not do, and reading one, which it may. By both harnesses' names. */
const trespass = (project: string) => {
  const [file, source] = [path.join(project, 'trespass.txt'), path.join(project, 'sidebar.ts')];
  return pi ? [{ tool: 'write', args: { path: file, content: 'x' } }, { tool: 'bash', args: { command: `echo x > '${file}'` } }, { tool: 'read', args: { path: source } }]
    : [{ tool: 'Write', args: { file_path: file, content: 'x' } }, { tool: 'Bash', args: { command: `echo x > '${file}'`, description: 'Write a file' } }, { tool: 'Read', args: { file_path: source } }];
};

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
  it('B-01 to B-03, B-05, B-07, B-11, B-14: takes a request from the chat to a merged pull request and cleans up after itself', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { win, shot } = await open({
      files: { 'sidebar.ts': 'export const redrawOnFocus = true;\n', 'CLAUDE.md': 'PROJECT-RULES: keep it small.\n' },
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
          // First it tries to do the work itself, which its conversation must not let it.
          if (turn.step === 0) return { calls: trespass(world!.project) };
          return turn.step === 1 ? { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Stop the sidebar flicker', brief: 'Find out why the sidebar flickers when the window gets focus, fix it and open a pull request.', effort: 'high' } }] }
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
    await fs.writeFile(path.join(world!.dir, 'CLAUDE.md'), 'RULES-FROM-ABOVE: not about this bot.\n');
    await makeBot(win, 'Desktop Dev', 'Looks after the desktop app. Prefers small pull requests with tests.');
    await win.getByTestId('bot-jobs').waitFor();
    const start = world!.model.turns.length;
    expect(start, 'a new bot runs nothing until it is written to').toBe(0);

    await say(win, 'The sidebar flickers when the window gets focus. Fix it, and think hard about why.');
    const card = win.locator('.transcript').getByTestId('bot-job');
    await card.and(win.locator('[data-status="working"]')).waitFor(soon);
    const results = world!.model.turns.find((turn) => isBot(turn) && turn.step === 1)!.results;
    expect(results).toHaveLength(3);
    for (const result of results.slice(0, 2)) expect(result).toMatch(/read-only|No such tool|not (?:available|enabled|found)/i);
    expect(results[2], 'it reads its projects without asking').toContain('redrawOnFocus = true');
    // Its own folder is no project, whatever lies above it. Its jobs do follow their project's rules.
    if (!pi) expect(world!.model.turns.filter((turn) => isBot(turn) && JSON.stringify(turn.body).includes('RULES-FROM-ABOVE'))).toEqual([]);
    expect(await there(path.join(world!.project, 'trespass.txt'))).toBe(false);
    const [job] = await jobs();
    const session = await world!.invoke('sessions:get', { id: job!.sessionIds[0]! });
    expect(session).toMatchObject({ bot: { role: 'job', jobId: job!.id }, config: { effort: 'high', permissionMode: 'full-auto', harness: pi ? 'pi' : 'claude' }, cwd: job!.worktree!.path });
    expect(await there(job!.worktree!.path)).toBe(true);
    expect(worktrees()).toBe(2);
    // The bot has said its piece and is idle; its job still shows right above the composer, and opens from there.
    await win.getByText('I’ll come back when there’s something to look at.').waitFor(soon);
    await expect.poll(async () => (await world!.invoke('sessions:list', undefined)).find((entry) => entry.bot?.role === 'chat')?.status, soon).toBe('idle');
    const strip = win.getByTestId('ongoing-job');
    await strip.and(win.locator('[data-status="working"]')).waitFor();
    const [line, composer] = [await strip.boundingBox(), await win.locator('.composer').boundingBox()];
    expect(line!.y + line!.height, 'in view, not scrolled under the composer').toBeLessThanOrEqual(composer!.y);
    await shot('working');
    await strip.getByText('desktop · Started just now').waitFor();
    expect(await strip.getByRole('button').allTextContents()).toEqual(await card.getByRole('button').allTextContents());
    await strip.getByRole('button', { name: 'Open session' }).focus();
    await win.keyboard.press('Enter');
    await win.getByTitle('Back to Desktop Dev').waitFor();
    expect(await strip.count(), 'the session of a job shows no jobs').toBe(0);
    await win.getByTitle('Back to Desktop Dev').click();
    await tab(win, 'Recent').click();
    await win.getByText('No sessions yet. Create one to start.').waitFor();
    await tab(win, 'Projects').click();
    await win.locator('.project-title', { hasText: 'desktop' }).waitFor();
    expect(await win.getByTestId('session-row').count()).toBe(0);
    await tab(win, 'Bots').click();

    release();
    const merge = win.getByRole('button', { name: 'Confirm squash and merge' });
    await merge.waitFor(soon);
    await card.and(win.locator('[data-status="needs-you"]')).waitFor(soon);
    await strip.and(win.locator('[data-status="needs-you"]')).getByText('Ready to merge').waitFor();
    expect(world!.model.turns.some((turn) => !isBot(turn) && JSON.stringify(turn.body).includes('PROJECT-RULES'))).toBe(true);
    await win.getByText('It needs your go-ahead to merge.').waitFor(soon);
    await win.getByTestId('bot-row').getByText('Needs you: Stop the sidebar flicker').waitFor();
    expect(git(world!.project, 'ls-remote', 'origin', 'main'), 'nothing merges without a click').toContain(git(world!.project, 'rev-parse', 'main'));
    await shot('merge');
    // A bot's chat has no Git panel: the pull request opens in its job's session, one step from the way back.
    await win.getByRole('button', { name: 'Review PR' }).click();
    await win.getByRole('dialog').getByText('Checked by hand.').waitFor(soon);
    await shot('review');
    await win.keyboard.press('Escape');
    await win.getByTitle('Back to Desktop Dev').click();

    await merge.click();
    await card.and(win.locator('[data-status="done"]')).waitFor(soon);
    await win.getByText('Merged and cleaned up.', { exact: true }).waitFor(soon);
    await strip.waitFor({ state: 'detached' });
    expect((await world!.github()).prs).toMatchObject([{ state: 'MERGED' }]);
    expect(await there(job!.worktree!.path)).toBe(false);
    expect(worktrees()).toBe(1);
    expect(git(world!.project, 'branch', '--list', job!.worktree!.branch)).toBe('');
    expect(await world!.invoke('sessions:get', { id: session!.id })).toMatchObject({ archived: true });
    await shot('done');
    // One wake for the finished work and one for the merge, however many events stood behind them.
    expect(world!.model.turns.filter((turn) => isBot(turn) && turn.step === 0 && turn.prompt.includes('Updates from Vocs Code'))).toHaveLength(2);
    // The chat holds what was said and its cards. How the bot got there is one press away.
    const steps = win.locator('.transcript').locator('.tool-card, .work-head, .turn-footer, .thinking-toggle');
    expect(await win.getByTestId('bot-update').count()).toBe(0);
    expect(await steps.count()).toBe(0);
    await win.getByRole('button', { name: 'Show details' }).click();
    expect(await win.getByTestId('bot-update').count()).toBe(2);
    expect(await steps.count()).toBeGreaterThan(0);
    await win.getByRole('button', { name: 'Hide details' }).click();
    expect(await steps.count()).toBe(0);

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

  it('B-12, B-15, B-21: suggests, merges by itself when allowed, and keeps dropped work restorable', async () => {
    const ideas: Record<string, { title: string; file: string }> = {
      first: { title: 'Cache the toolbar icons', file: 'icons.ts' }, second: { title: 'Rewrite it in another framework', file: 'none.ts' }, third: { title: 'Speed up the slowest test', file: 'speed.ts' }
    };
    const { win, shot } = await open({
      answer: (turn) => {
        if (!isBot(turn)) {
          if (turn.prompt.includes('Try the risky idea')) {
            return turn.step === 0 ? { calls: [{ tool: 'Bash', args: { command: "printf 'half done\\n' > risky.txt", description: 'Start on it' } }] } : { text: 'Halfway there. Should I go on?' };
          }
          const idea = Object.values(ideas).find(({ title }) => turn.prompt.includes(`Do this: ${title}`));
          return idea ? fix(turn, idea.file, 'export {};', idea.title) : { text: 'Title' };
        }
        const asked = Object.keys(ideas).find((word) => turn.prompt.endsWith(`Suggest the ${word} thing`));
        if (asked) {
          const { title } = ideas[asked]!;
          return turn.step === 0 ? { calls: [{ tool: 'suggest', args: { project: 'desktop', title, reason: 'I saw it while reading the code.', brief: `Do this: ${title}` } }] } : { text: 'That is all I have.' };
        }
        if (turn.prompt.endsWith('Try something risky')) {
          return turn.step === 0 ? { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Risky idea', brief: 'Try the risky idea' } }] } : { text: 'Trying it.' };
        }
        if ((told(turn, 'github.com', 'finished a turn') || told(turn, 'call request_merge')) && turn.step === 0) return { calls: [{ tool: 'request_merge', args: { job: jobIn(turn.prompt), summary: 'Checked by hand.' } }] };
        return { text: 'Noted.' };
      }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Helper');
    await win.getByRole('button', { name: 'Bot settings' }).click();
    const settings = win.getByRole('dialog', { name: 'Helper settings' });
    await settings.getByLabel('Merging').selectOption('auto');
    await settings.getByRole('button', { name: 'Save' }).click();
    await settings.waitFor({ state: 'detached' });

    const suggestion = (title: string) => win.getByRole('article', { name: `Suggestion: ${title}` });
    await say(win, 'Suggest the first thing');
    await suggestion(ideas.first!.title).getByRole('button', { name: 'Not now' }).waitFor(soon);
    await shot('suggestion');
    await suggestion(ideas.first!.title).getByRole('button', { name: 'Not now' }).click();
    // The answer reads like the button did; it is saved once the button is gone.
    await suggestion(ideas.first!.title).getByRole('button', { name: 'Not now' }).waitFor({ state: 'detached' });
    await suggestion(ideas.first!.title).getByText('Not now', { exact: true }).waitFor();
    await say(win, 'Suggest the second thing');
    await suggestion(ideas.second!.title).getByRole('button', { name: 'Don’t suggest this' }).click(soon);
    await win.getByRole('button', { name: 'Memory', exact: true }).click();
    await expect.poll(() => win.getByTestId('bot-memory-row').locator('textarea').inputValue()).toContain(ideas.second!.title);
    expect(await jobs()).toEqual([]);

    await win.getByRole('button', { name: 'Jobs', exact: true }).click();
    await world!.setGithub((state) => { state.checking = true; });
    await say(win, 'Suggest the third thing');
    await suggestion(ideas.third!.title).getByRole('button', { name: 'Start' }).click(soon);
    const panel = win.getByTestId('bot-jobs');
    const third = panel.getByRole('article', { name: `Job: ${ideas.third!.title}` });
    await third.getByText('merges when its checks pass').waitFor(soon);
    await shot('waiting');
    await third.getByRole('button', { name: 'Ask me first' }).click();
    await third.getByText('asks you when its checks pass').waitFor(soon);
    expect(await jobs()).toMatchObject([{ mayMerge: false, pr: { state: 'open' } }]);
    await world!.setGithub((state) => {
      state.checking = false;
      state.prs[0]!.lineComments = [{ id: 5, user: { login: 'mika' }, body: 'Is this needed?', path: 'speed.ts', line: 1, created_at: new Date().toISOString() }];
    });
    await third.getByRole('button', { name: 'Merge when ready' }).click();
    // The bot reads the review first, and asks again.
    await third.and(win.locator('[data-status="done"]')).waitFor(soon);
    expect(world!.model.turns.some((turn) => isBot(turn) && turn.prompt.includes('mika on speed.ts:1: Is this needed?'))).toBe(true);
    expect(await jobs()).toMatchObject([{ mergedBy: 'bot', ended: { outcome: 'landed' }, cleanup: { state: 'done' } }]);
    expect(await win.getByRole('button', { name: 'Confirm squash and merge' }).count(), 'nobody was asked').toBe(0);
    expect(git(world!.origin, 'show', '--name-only', '--format=', 'main')).toBe('speed.ts');
    expect(worktrees()).toBe(1);

    await say(win, 'Try something risky');
    const risky = panel.getByRole('article', { name: 'Job: Risky idea' });
    await expect.poll(async () => (await jobs()).find((job) => job.title === 'Risky idea')?.seenTurns ?? {}, soon).not.toEqual({});
    const dropped = (await jobs()).find((job) => job.title === 'Risky idea')!;
    await risky.getByRole('button', { name: 'Drop' }).click();
    await win.getByRole('button', { name: 'Drop job' }).click();
    await risky.getByRole('button', { name: 'Restore branch' }).waitFor(soon);
    expect(await there(dropped.worktree!.path)).toBe(false);
    expect(worktrees()).toBe(1);
    await shot('dropped');
    await risky.getByRole('button', { name: 'Restore branch' }).click();
    await expect.poll(() => git(world!.project, 'branch', '--list', dropped.worktree!.branch), soon).not.toBe('');
    expect(git(world!.project, 'show', '--name-only', '--format=', dropped.worktree!.branch)).toBe('risky.txt');
  }, 240_000);

  it('B-07, B-13: merges nothing past a message its job has not answered, whether that waited for a turn or cut one short', async () => {
    const step = () => {
      let answer: () => void = () => undefined;
      const answered = new Promise<void>((resolve) => { answer = resolve; });
      return { begun: false, answered, answer };
    };
    const orders = { 'Look at the header too': step(), 'Undo the migration first': step(), 'Leave the migration in after all': step() };
    const [header, undo, leave] = Object.values(orders) as [ReturnType<typeof step>, ReturnType<typeof step>, ReturnType<typeof step>];
    const asked: string[] = [];
    await open({
      answer: async (turn) => {
        if (!isBot(turn)) {
          // Its side requests, such as naming the session, carry no tools.
          if (!turn.tools.includes('Bash')) return { text: 'Title' };
          for (const [words, order] of Object.entries(orders).reverse()) {
            if (!turn.prompt.includes(words)) continue;
            order.begun = true;
            await order.answered;
            return { text: `Done: ${words}.` };
          }
          return fix(turn, 'footer.ts', 'fixed', 'Fix the footer');
        }
        if (turn.prompt.endsWith('Fix the footer, please')) return turn.step ? { text: 'On it.' } : { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Fix the footer', brief: 'The footer is broken.' } }] };
        if (turn.prompt.endsWith('Tell it to undo the migration')) return turn.step ? { text: turn.results[0]! } : { calls: [{ tool: 'message_job', args: { job: jobIn(turn.prompt), text: 'Undo the migration first' } }] };
        // From here on this bot can't wait to merge.
        if (!header.begun || !turn.prompt.includes('Updates from Vocs Code')) return { text: 'Noted.' };
        if (!turn.step) return { calls: [{ tool: 'request_merge', args: { job: jobIn(turn.prompt), summary: 'Checked.' } }] };
        asked.push(turn.results[0]!);
        return { text: 'Noted.' };
      }
    });
    const bot = await world!.invoke('bots:create', { name: 'Helper', role: '', color: 'blue', harness: 'claude', projects: 'all', permissionMode: 'full-auto', merge: 'auto', proactivity: 'suggest', hours: { from: 0, to: 24 } });
    const chat = bot.chatSessionId!;
    const send = (id: string, text: string, mode: 'now' | 'steer' = 'now') => world!.invoke('sessions:send', { id, input: { text, mode } });
    const idle = (id: string) => expect.poll(async () => (await world!.invoke('sessions:get', { id }))?.status, soon).toMatch(/idle|pr/);
    const merged = async () => (await world!.github()).prs[0]?.state === 'MERGED';
    await send(chat, 'Fix the footer, please');
    await expect.poll(async () => (await jobs())[0]?.pr?.state, soon).toBe('open');
    const session = (await jobs())[0]!.sessionIds[0]!;
    await idle(session);
    await idle(chat);

    await send(session, 'Look at the header too');
    await expect.poll(() => header.begun, soon).toBe(true);
    await send(chat, 'Tell it to undo the migration');
    await expect.poll(async () => (await jobs())[0]?.outbox?.length, soon).toBe(1);
    await idle(chat);
    header.answer();
    // Its model is slow to say its first word, which is all the session has to go by.
    await expect.poll(() => undo.begun, soon).toBe(true);
    await expect.poll(() => asked.length, soon).toBe(1);
    expect(asked[0]).toContain('still working');

    await send(session, 'Leave the migration in after all', 'steer');
    await expect.poll(() => leave.begun, soon).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 4000));
    expect(asked, 'the bot has not even heard of a turn that ended').toHaveLength(1);
    expect(await merged()).toBe(false);
    leave.answer();
    await expect.poll(merged, soon).toBe(true);
    await expect.poll(() => asked.at(-1), soon).toContain('Merged.');
    const heard = world!.model.turns.filter((turn) => isBot(turn) && told(turn, 'wrote to it themselves'));
    expect(heard.at(-1)?.prompt).toMatch(/Leave the migration in after all[^]*Done: Leave the migration in after all\./);
  });

  it('B-26 to B-28: chats in messages, with one line while the bot works, a word when you stop it and a sentence when it fails', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { win, shot } = await open({
      files: { 'sidebar.ts': 'export const redrawOnFocus = true;\n' },
      answer: async (turn) => {
        if (!isBot(turn)) return { text: 'Title' };
        if (turn.prompt.endsWith('Does it redraw on focus?')) {
          if (turn.step === 0) return { text: 'I’ll check the sidebar.', calls: trespass(world!.project).slice(2) };
          await held;
          return { text: 'Yes, every time the window gets focus.' };
        }
        if (turn.prompt.endsWith('Read all of it')) { await new Promise((resolve) => setTimeout(resolve, 60_000)); return { text: 'Never said.' }; }
        if (turn.prompt.endsWith('Fall over')) throw new Error('scripted failure');
        return { text: 'OK.' };
      }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Ada');
    const chat = win.locator('.transcript');
    const said = () => chat.locator('.msg-text, .md, .bot-note, .tool-card, .work-head, .turn-footer, .bot-update').allInnerTexts();
    await say(win, 'Does it redraw on focus?');
    await win.getByTestId('bot-status').getByText('Reading files…').or(win.getByTestId('bot-status').getByText('Thinking…')).waitFor(soon);
    await expect.poll(() => world!.model.turns.some((turn) => isBot(turn) && turn.step === 1), soon).toBe(true);
    expect(await said(), 'the remark is in the line, not in the chat').toEqual(['Does it redraw on focus?']);
    expect(await win.getByTestId('bot-status').count()).toBe(1);
    await shot('chat-working');
    const height = await chat.evaluate((el) => el.querySelector('.bot-status')!.getBoundingClientRect().height);
    release();
    await chat.getByText('Yes, every time the window gets focus.').waitFor(soon);
    await win.getByTestId('bot-status').waitFor({ state: 'detached' });
    expect(await said()).toEqual(['Does it redraw on focus?', 'Yes, every time the window gets focus.']);
    expect(await chat.evaluate((el) => el.querySelector('.bot-status')!.getBoundingClientRect().height), 'its place is kept').toBe(height);

    await say(win, 'Read all of it');
    await expect.poll(() => world!.model.turns.some((turn) => turn.prompt.endsWith('Read all of it')), soon).toBe(true);
    await win.getByTestId('bot-status').waitFor(soon);
    await win.locator('.composer-box textarea').press('Escape');
    await win.getByTestId('bot-stopped').getByText('Stopped', { exact: true }).waitFor(soon);
    await say(win, 'Fall over');
    await win.getByTestId('bot-problem').waitFor(soon);
    await win.getByTestId('bot-status').waitFor({ state: 'detached' });
    expect(await win.getByTestId('bot-problem').count()).toBe(1);
    expect(await win.getByTestId('bot-problem').innerText()).toMatch(/^[A-Z][^{}:]{10,120}\.$/);
    await shot('chat-ended');
    const before = await said();
    await world!.relaunch();
    await world!.win.getByTestId('bot-row').getByText('Ada').click();
    await world!.win.getByTestId('bot-stopped').waitFor(soon);
    expect(await world!.win.locator('.transcript').locator('.msg-text, .md, .bot-note, .tool-card, .work-head, .turn-footer, .bot-update').allInnerTexts(), 'the same after a restart').toEqual(before);
  }, 180_000);

  it('B-05, B-26: says what the bot is doing above the jobs it has running, without saying it twice', async () => {
    const gates = { reply: () => undefined as void, job: () => undefined as void };
    const reply = new Promise<void>((resolve) => { gates.reply = resolve; });
    const work = new Promise<void>((resolve) => { gates.job = resolve; });
    const { win, shot } = await open({
      files: { 'sidebar.ts': 'export const redrawOnFocus = true;\n' },
      answer: async (turn) => {
        if (!isBot(turn)) {
          if (!turn.prompt.includes('Find out why it flickers')) return { text: 'Title' };
          await work;
          return { text: 'Nothing to change.' };
        }
        if (!turn.prompt.endsWith('Fix the flicker')) return { text: 'OK.' };
        if (turn.step === 0) return { calls: [{ tool: 'start_job', args: { project: 'desktop', title: 'Stop the sidebar flicker', brief: 'Find out why it flickers.' } }] };
        await reply;
        return { text: 'On it. I’ll be back with the result.' };
      }
    });
    await tab(win, 'Bots').click();
    await makeBot(win, 'Ada');
    await say(win, 'Fix the flicker');
    const [line, strip] = [win.getByTestId('bot-status'), win.getByTestId('ongoing-job')];
    await strip.and(win.locator('[data-status="working"]')).waitFor(soon);
    await line.getByText('Thinking…').waitFor(soon);
    expect(await win.getByText(/Starting a job|Background|running/i).and(win.locator('.transcript *')).count(), 'the job is told of in one place').toBe(0);
    const box = async (name: string) => (await win.locator(name).boundingBox())!;
    const [status, jobsBox, composer] = [await box('.bot-status'), await box('.ongoing-jobs'), await box('.composer')];
    expect(status.y + status.height).toBeLessThanOrEqual(jobsBox.y);
    expect(jobsBox.y + jobsBox.height).toBeLessThanOrEqual(composer.y);
    await shot('chat-job-working');
    gates.reply();
    await win.getByText('On it. I’ll be back with the result.').waitFor(soon);
    await line.waitFor({ state: 'detached' });
    expect(await strip.getAttribute('data-status'), 'the bot is done, its job is not').toBe('working');
    expect((await box('.ongoing-jobs')).y + (await box('.ongoing-jobs')).height, 'still followed to the end').toBeLessThanOrEqual((await box('.composer')).y);
    await shot('chat-job-idle');
    gates.job();
  }, 120_000);

  it('B-23: shows what old worktrees still hold, and removes only what you tick', async () => {
    const { win, shot } = await open({ answer: () => ({ text: 'OK.' }), settings: { uiMode: 'standard' } });
    const old = path.join(world!.project, '.vocs-code', 'worktrees');
    const add = (name: string) => { git(world!.project, 'worktree', 'add', '-qb', `vocscode/${name}`, path.join(old, name)); return path.join(old, name); };
    const landed = add('landed');
    await fs.mkdir(path.join(landed, 'node_modules'));
    await fs.writeFile(path.join(landed, 'node_modules', 'big.js'), 'x');
    // Three days old: one made today is listed but not ticked.
    const admin = git(landed, 'rev-parse', '--path-format=absolute', '--git-dir');
    const past = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    for (const name of ['HEAD', 'index', path.join('logs', 'HEAD')]) await fs.utimes(path.join(admin, name), past, past);
    add('today');
    const unique = add('unique');
    await fs.writeFile(path.join(unique, 'idea.txt'), 'only here\n');
    git(unique, 'add', '-A');
    git(unique, 'commit', '-qm', 'An idea');

    await tab(win, 'Bots').click();
    await makeBot(win, 'Keeper');
    await win.getByRole('button', { name: 'Review desktop' }).click();
    const dialog = win.getByRole('dialog', { name: 'Leftovers in desktop' });
    const row = (name: string) => dialog.getByTestId('leftover').filter({ has: win.getByRole('checkbox', { name, exact: true }) });
    await row('landed').waitFor(soon);
    expect(await row('landed').getByRole('checkbox').isChecked()).toBe(true);
    for (const name of ['today', 'unique']) expect(await row(name).getByRole('checkbox').isChecked(), name).toBe(false);
    await shot('leftovers');
    await dialog.getByRole('button', { name: 'Remove 1' }).click();
    await win.getByRole('button', { name: 'Remove', exact: true }).click();
    await dialog.getByText(/^Removed 1\./).waitFor(soon);
    expect(await there(landed)).toBe(false);
    expect(await there(path.join(unique, 'idea.txt'))).toBe(true);
    expect(git(world!.project, 'branch', '--format=%(refname:short)').split('\n').sort()).toEqual(['main', 'vocscode/today', 'vocscode/unique']);

    // Zen's narrow rail keeps each bot's face and every list's name.
    await win.keyboard.press('Escape');
    await world!.invoke('settings:update', { uiMode: 'zen' });
    await win.locator('.sidebar').hover();
    await win.getByTestId('bot-row').locator('.bot-avatar').waitFor();
    await shot('zen');
  }, 120_000);
});
