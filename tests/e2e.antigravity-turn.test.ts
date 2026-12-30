/** No-provider Electron regression: a scripted agy exercises the real ACP stdio transport. */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication } from 'playwright-core';
import { expectQuietWindow, isolatedEnv, newSessionHarness, openNewSession, pickModel, seedSettings } from './e2e-ui';

const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const firstReply = 'The first reply arrived before Antigravity stalled.';
const followUp = 'Confirm Antigravity recovered.';
const followUpReply = 'The follow-up reached a new ACP process.';
const planPrompt = 'Plan how to pin the registry.';
const questionPrompt = 'Ask me which window and models to use.';

async function scriptedAgy(tmp: string, cancelLog: string): Promise<string> {
  const script = path.join(tmp, 'scripted-agy.cjs');
  await fs.writeFile(script, `
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
if (process.argv.includes('--version')) { console.log('agy 99.0.0'); process.exit(0); }
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
let stuck = false;
let supportsForm = false;
const pending = new Map();
createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === undefined && msg.id !== undefined) {
    const done = pending.get(msg.id);
    if (done) { pending.delete(msg.id); done(msg.result); }
    return;
  }
  const { id, method, params } = msg;
  const reply = (result) => send({ id, result });
  const chunk = (text) => send({ method: 'session/update', params: {
    sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
  } });
  switch (method) {
    case 'initialize':
      supportsForm = !!params.clientCapabilities?.elicitation?.form;
      reply({ protocolVersion: params.protocolVersion, agentCapabilities: { sessionCapabilities: { list: {} } } });
      break;
    case 'session/list': reply({ sessions: [] }); break;
    case 'session/new': reply({ sessionId: 'scripted-' + process.pid, modes: {
      currentModeId: 'default', availableModes: [{ id: 'default', name: 'Default' }]
    } }); break;
    case 'session/set_mode': reply({}); break;
    case 'session/prompt':
      if (stuck) break;
      if (params.prompt.some((block) => block.text === 'Check the project status.')) {
        const update = (update) => send({ method: 'session/update', params: { sessionId: params.sessionId, update } });
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking.' } });
        update({ sessionUpdate: 'tool_call', toolCallId: 'status', title: 'MCP Tool project_status', kind: 'execute', status: 'in_progress' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'status', status: 'failed', content: [
          { type: 'content', content: { type: 'text', text: 'permission check failed for mcp "vocs-bots/project_status": user denied permission' } }
        ] });
        reply({ stopReason: 'end_turn' });
        break;
      }
      if (params.prompt.some((block) => block.type === 'text' && block.text.includes(${JSON.stringify(questionPrompt)}))) {
        if (!supportsForm) {
          chunk('No form capability advertised.');
          reply({ stopReason: 'end_turn' });
          break;
        }
        send({ method: 'session/update', params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'tool_call', toolCallId: 'ask-1', name: 'ask_question', kind: 'other', title: 'Run ask_question', status: 'in_progress' }
        } });
        const reqId = 'elicit-1';
        pending.set(reqId, (result) => {
          send({ method: 'session/update', params: {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'ask-1', status: 'completed' }
          } });
          chunk('ELICIT_RESULT:' + JSON.stringify(result));
          reply({ stopReason: 'end_turn' });
        });
        send({
          id: reqId,
          method: 'elicitation/create',
          params: {
            sessionId: params.sessionId,
            toolCallId: 'ask-1',
            mode: 'form',
            message: 'The agent has 2 questions.',
            requestedSchema: {
              type: 'object',
              properties: {
                q1: {
                  type: 'string',
                  title: 'Which 30-minute window?',
                  oneOf: [
                    { const: '1', title: '09:30–10:00 ET' },
                    { const: '2', title: '10:00–10:30 ET' }
                  ]
                },
                q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer' },
                q2: {
                  type: 'array',
                  title: 'Which models?',
                  items: {
                    anyOf: [
                      { const: '1', title: 'LightGBM' },
                      { const: '2', title: 'SideGuard' }
                    ]
                  }
                },
                q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer' }
              }
            }
          }
        });
      } else if (params.prompt.some((block) => block.type === 'text' && block.text.includes(${JSON.stringify(followUp)}))) {
        chunk(${JSON.stringify(followUpReply)});
        reply({ stopReason: 'end_turn' });
      } else {
        stuck = true;
        chunk(${JSON.stringify(firstReply)});
        // No prompt result, and keep stdin open until the app stops the CLI.
      }
      break;
    case 'session/cancel':
      appendFileSync(${JSON.stringify(cancelLog)}, 'cancel\\n');
      break; // A cancellation notification does not settle the original prompt.
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: 'Unexpected method: ' + method } });
  }
});
`);
  const isWin = process.platform === 'win32';
  const shim = path.join(tmp, isWin ? 'agy.cmd' : 'agy');
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await fs.writeFile(shim, isWin
    // Only --version matters to the fixture; avoid re-parsing the JSON --settings argument in cmd.
    ? `@echo off\r\n"${process.execPath}" "${script}" %1\r\n`
    : `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(script)} "$@"\n`, { mode: 0o755 });
  return shim;
}

/** A scripted `vh` with vh's own catalog, modes, plan review and protected-file request. */
async function scriptedVh(tmp: string, log: string): Promise<string> {
  const script = path.join(tmp, 'scripted-vh.cjs');
  await fs.writeFile(script, `
const { appendFileSync } = require('node:fs');
const { createInterface } = require('node:readline');
if (process.argv.includes('--version')) { console.log('vh 0.1.0'); process.exit(0); }
const model = (id, ready) => ({ model: id, name: id, context: 200000, maxOutput: 8000, price: null, images: false, efforts: ['low', 'high'], defaultEffort: 'high', ready });
if (process.argv.includes('models')) {
  console.log(JSON.stringify([model('anthropic/not-ready', false), model('deepseek/scripted-model', true)]));
  process.exit(0);
}
const record = (line) => appendFileSync(${JSON.stringify(log)}, line + '\\n');
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const select = (id, category, currentValue, values) => ({ type: 'select', id, name: id, category, currentValue, options: values.map((value) => ({ value, name: value })) });
let current = 'anthropic/not-ready';
const configOptions = () => [select('model', 'model', current, ['anthropic/not-ready', 'deepseek/scripted-model']), select('effort', 'thought_level', 'high', ['low', 'high'])];
const modes = { currentModeId: 'default', availableModes: ['default', 'acceptEdits', 'plan', 'bypassPermissions'].map((id) => ({ id, name: id })) };
const decline = { optionId: 'decline', name: 'Decline', kind: 'reject_once' };
let answered;
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) return answered(result.outcome.optionId);
  const reply = (value) => send({ id, result: value });
  const update = (value) => send({ method: 'session/update', params: { sessionId: params.sessionId, update: value } });
  const ask = (toolCall, options, then) => { answered = (option) => { record('answer ' + option); then(option); }; send({ id: 'ask', method: 'session/request_permission', params: { sessionId: params.sessionId, toolCall, options } }); };
  switch (method) {
    case 'initialize': reply({ protocolVersion: 1, agentInfo: { name: 'vocs-harness', version: '0.1.0' }, agentCapabilities: { sessionCapabilities: { resume: {} } } }); break;
    case 'session/new': reply({ sessionId: 'vh-e2e', modes, configOptions: configOptions() }); break;
    case 'session/set_mode': record('mode ' + params.modeId); reply({}); break;
    case 'session/set_config_option': if (params.configId === 'model') { current = params.value; record('model ' + current); } reply({ configOptions: configOptions() }); break;
    case 'session/prompt':
      if (params.prompt[0].text === ${JSON.stringify(planPrompt)}) {
        ask({ toolCallId: 'plan', title: 'The plan is ready', kind: 'switch_mode', status: 'pending', rawInput: { plan: '# Pin the registry' } },
          [{ optionId: 'acceptEdits', name: 'Yes', kind: 'allow_always' }, decline], () => reply({ stopReason: 'end_turn' }));
      } else {
        ask({ toolCallId: 'write', name: 'write', title: 'Write .npmrc', kind: 'edit', status: 'pending', locations: [], rawInput: { path: '.npmrc' },
          content: [{ type: 'content', content: { type: 'text', text: 'This changes .npmrc, a protected file.' } }] },
          [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, decline], (option) => {
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'The write was answered with ' + option + '.' } });
            reply({ stopReason: 'end_turn' });
          });
      }
      break;
    default: if (id !== undefined) send({ id, error: { code: -32601, message: 'Unexpected method: ' + method } });
  }
});
`);
  const isWin = process.platform === 'win32';
  const shim = path.join(tmp, isWin ? 'vh.cmd' : 'vh');
  await fs.writeFile(shim, isWin ? `@echo off\r\n"${process.execPath}" "${script}" %*\r\n` : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
  return shim;
}

describe.runIf(process.env.VOCS_CODE_E2E_UI === '1')('electron e2e: Vocs Harness', () => {
  it('shows a plan in Plan, then asks before a protected file even in Edits', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-harness-turn-'));
    const [userData, project, log] = ['userData', 'project', 'vh.log'].map((name) => path.join(tmp, name)) as [string, string, string];
    let app: ElectronApplication | undefined;
    try {
      await Promise.all([userData, project].map((dir) => fs.mkdir(dir)));
      await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
        defaultHarness: 'vocs-harness', defaultPermissionMode: 'plan', binaries: { vh: await scriptedVh(tmp, log) }
      }));
      const packaged = process.env.HARNESS_E2E_EXE;
      const dataArg = `--user-data-dir=${userData}`;
      app = await electron.launch({
        executablePath: packaged || (require('electron') as string),
        args: packaged ? [dataArg] : [path.join(root, 'out', 'main', 'index.js'), dataArg],
        env: isolatedEnv(userData),
        timeout: 30_000
      });
      const win = await app.firstWindow();
      await win.waitForSelector('.brand', { timeout: 20_000 });
      await expectQuietWindow(app);
      win.setDefaultTimeout(12_000);

      await openNewSession(win);
      await newSessionHarness(win, 'Vocs Harness (ACP)').click();
      // Before pickModel, whose search would hide it anyway.
      await win.locator('.ns-col-model .mp-name[title="deepseek/scripted-model"]').waitFor({ state: 'visible' });
      expect(await win.locator('.ns-col-model .mp-name[title="anthropic/not-ready"]').count()).toBe(0);
      await pickModel(win, 'deepseek/scripted-model');
      await win.getByRole('button', { name: /^Start session/ }).click();
      const composer = win.locator('.composer');
      const say = async (text: string) => {
        await composer.locator('textarea').fill(text);
        await composer.getByRole('button', { name: 'Send', exact: true }).click();
      };
      const complete = win.locator('.turn-footer .turn-label').getByText('Turn complete', { exact: true });

      await say(planPrompt);
      await win.locator('.msg-plan').getByRole('heading', { name: 'Pin the registry' }).waitFor({ state: 'visible' });
      await complete.first().waitFor({ state: 'visible' });
      expect(await win.locator('.approval').count()).toBe(0);

      await composer.getByRole('button', { name: 'Permission mode: Plan' }).click();
      await win.locator('.menu-item').filter({ hasText: 'Accept edits' }).click();
      await composer.getByRole('button', { name: 'Permission mode: Edits' }).waitFor();
      await say('Carry it out.');
      const card = win.locator('.approval.pending');
      await card.getByText('This changes .npmrc, a protected file.').waitFor({ state: 'visible' });
      expect(await card.getByRole('button', { name: /session/i }).count()).toBe(0);
      await card.getByRole('button', { name: 'Allow once', exact: true }).click();
      await win.locator('.msg-assistant .md').getByText('The write was answered with once.').waitFor({ state: 'visible' });
      await expect.poll(() => complete.count()).toBe(2);
      expect((await fs.readFile(log, 'utf8')).trim().split('\n')).toEqual(['mode plan', 'model deepseek/scripted-model', 'answer decline', 'mode default', 'answer once']);
    } finally {
      await app?.close();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 90_000);
});

describe.runIf(process.env.VOCS_CODE_E2E_UI === '1')('electron e2e: Antigravity stuck turn recovery', () => {
  it('keeps the reply, clears the streaming cursor on Interrupt, and delivers a new prompt', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-antigravity-turn-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const cancelLog = path.join(tmp, 'cancel.log');
    let app: ElectronApplication | undefined;
    try {
      await Promise.all([userData, project].map((dir) => fs.mkdir(dir)));
      const agy = await scriptedAgy(tmp, cancelLog);
      await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
        defaultHarness: 'antigravity', binaries: { agy }
      }));
      const packaged = process.env.HARNESS_E2E_EXE;
      const dataArg = `--user-data-dir=${userData}`;
      app = await electron.launch({
        executablePath: packaged || (require('electron') as string),
        args: packaged ? [dataArg] : [path.join(root, 'out', 'main', 'index.js'), dataArg],
        env: isolatedEnv(userData),
        timeout: 30_000
      });
      const win = await app.firstWindow();
      await win.waitForSelector('.brand', { timeout: 20_000 });
      await expectQuietWindow(app);
      win.setDefaultTimeout(12_000);

      await openNewSession(win);
      await newSessionHarness(win, 'Google Antigravity (ACP)').click();
      await win.getByRole('button', { name: /^Start session/ }).click();
      const composer = win.locator('.composer');
      const draft = composer.locator('textarea');
      const send = composer.getByRole('button', { name: 'Send', exact: true });
      const interrupt = composer.getByTitle('Interrupt (Esc)', { exact: true });
      const assistant = win.locator('.msg-assistant .md');
      const streaming = assistant.and(win.locator('.streaming'));
      const turns = win.locator('.turn-footer .turn-label');

      await draft.fill('Give me a reply and leave the turn open.');
      await send.click();
      await streaming.filter({ hasText: firstReply }).waitFor({ state: 'visible' });
      expect(await turns.count()).toBe(0);
      await interrupt.click();
      await expect.poll(() => fs.readFile(cancelLog, 'utf8').catch(() => ''), { timeout: 3_000 }).toBe('cancel\n');
      await turns.getByText('Interrupted', { exact: true }).waitFor({ state: 'visible', timeout: 15_000 });
      await streaming.waitFor({ state: 'detached' });
      await interrupt.waitFor({ state: 'hidden' });
      expect(await assistant.allInnerTexts()).toEqual([firstReply]);
      expect(await turns.allInnerTexts()).toEqual(['Interrupted']);

      // Sending again (not just typing) proves the composer is out of queue mode and the
      // adapter can reconnect. The scripted process that got stuck never answers another prompt.
      await draft.fill(followUp);
      await send.click();
      await turns.getByText('Turn complete', { exact: true }).waitFor({ state: 'visible' });
      expect(await assistant.allInnerTexts()).toEqual([firstReply, followUpReply]);
      expect(await turns.allInnerTexts()).toEqual(['Interrupted', 'Turn complete']);

      await draft.fill('Check the project status.');
      await send.click();
      await expect.poll(() => turns.count()).toBe(3);
      expect(await turns.last().innerText()).not.toBe('Turn complete');
      await win.getByText(/Antigravity reported a tool permission denial/).first().waitFor();
    } finally {
      await app?.close();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 90_000);

  it('renders Antigravity ask_question options interactively, sends selected answers back over ACP, and persists the decision across restart', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-antigravity-question-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const cancelLog = path.join(tmp, 'cancel.log');
    let app: ElectronApplication | undefined;
    try {
      await Promise.all([userData, project].map((dir) => fs.mkdir(dir)));
      const agy = await scriptedAgy(tmp, cancelLog);
      await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
        defaultHarness: 'antigravity', binaries: { agy }
      }));
      const packaged = process.env.HARNESS_E2E_EXE;
      const dataArg = `--user-data-dir=${userData}`;
      const launchOpts = {
        executablePath: packaged || (require('electron') as string),
        args: packaged ? [dataArg] : [path.join(root, 'out', 'main', 'index.js'), dataArg],
        env: isolatedEnv(userData),
        timeout: 30_000
      };
      app = await electron.launch(launchOpts);
      const win = await app.firstWindow();
      await win.waitForSelector('.brand', { timeout: 20_000 });
      await expectQuietWindow(app);
      win.setDefaultTimeout(12_000);

      await openNewSession(win);
      await newSessionHarness(win, 'Google Antigravity (ACP)').click();
      await win.getByRole('button', { name: /^Start session/ }).click();
      const composer = win.locator('.composer');
      await composer.locator('textarea').fill(questionPrompt);
      await composer.getByRole('button', { name: 'Send', exact: true }).click();

      const card = win.locator('.approval.pending');
      await card.waitFor({ state: 'visible', timeout: 20_000 });
      expect(await card.locator('.approval-title').innerText()).toBe('Antigravity has 2 questions');
      // Confirm each choice registered before the next one, then that no later choice undid an earlier one.
      const choices = ['10:00–10:30 ET', 'LightGBM', 'SideGuard'].map((name) => card.getByRole('button', { name, exact: true }));
      for (const choice of choices) {
        await choice.click();
        await expect.poll(() => choice.getAttribute('aria-pressed'), { timeout: 5_000 }).toBe('true');
      }
      await card.getByRole('textbox', { name: 'Additional context (optional)' }).fill('Use 2025 data.');
      expect(await Promise.all(choices.map((choice) => choice.getAttribute('aria-pressed')))).toEqual(['true', 'true', 'true']);
      await card.getByRole('button', { name: 'Answer', exact: true }).click();

      const assistant = win.locator('.msg-assistant .md');
      await assistant.filter({ hasText: 'ELICIT_RESULT:' }).waitFor({ state: 'visible', timeout: 20_000 });
      await win.locator('.turn-footer .turn-label').getByText('Turn complete', { exact: true }).waitFor({ state: 'visible' });
      const replyText = await assistant.last().innerText();
      const parsed = JSON.parse(replyText.slice(replyText.indexOf('ELICIT_RESULT:') + 'ELICIT_RESULT:'.length));
      expect(parsed).toEqual({
        action: 'accept',
        content: { q1: '2', q2: ['1', '2'], q2_other: 'Additional context: Use 2025 data.' }
      });

      // Restart Electron and verify the decided question card kept the user's selections and context.
      await app.close();
      app = undefined;
      app = await electron.launch(launchOpts);
      const reopened = await app.firstWindow();
      await reopened.waitForSelector('.brand', { timeout: 20_000 });
      await expectQuietWindow(app);
      const saved = reopened.locator('.approval.decided');
      await saved.waitFor({ state: 'visible', timeout: 15_000 });
      expect(await saved.getByText('10:00–10:30 ET', { exact: true }).isVisible()).toBe(true);
      expect(await saved.getByText('LightGBM', { exact: true }).isVisible()).toBe(true);
      expect(await saved.getByText('SideGuard', { exact: true }).isVisible()).toBe(true);
      expect(await saved.getByText('Use 2025 data.', { exact: true }).isVisible()).toBe(true);
    } finally {
      await app?.close();
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 120_000);
});
