/**
 * Electron end-to-end for composer dictation. Chromium's fake microphone (a steady tone) feeds the
 * real recorder, the clip goes through the real `dictation:transcribe` handler, and a custom
 * OpenAI-compatible provider pointed at a local HTTP server stands in for the cloud — so the suite
 * proves what jsdom cannot: the microphone opens in the real window, the clip reaches the provider
 * as a 16 kHz mono WAV, and the transcript lands in the draft without anything being sent. It also
 * flips Voice: Cloud / Local in Composer options and checks the choice is saved and, with no local model downloaded,
 * that Settings → Voice opens with the download offered. No provider key; requires `npm run build`
 * first; gated by VOCS_CODE_E2E_UI=1.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import type { ApprovalRequest, SessionMeta, TranscriptItem } from '../src/shared/types';
import { expectQuietWindow, isolatedEnv, openNewSession, seedSettings } from './e2e-ui';
import { offlinePi } from './support/offline-pi';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
let app: ElectronApplication | null = null;
let server: http.Server | null = null;

afterAll(async () => {
  await app?.close().catch(() => undefined);
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

const T = Date.now() - 60_000;

interface Upload {
  url: string;
  model: string | null;
  language: string | null;
  wav: Buffer;
}

describe.runIf(enabled)('electron e2e: dictation', () => {
  it('records the microphone, transcribes through the provider and inserts the text without sending it', async () => {
    const uploads: Upload[] = [];
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', async () => {
        const form = await new Response(new Uint8Array(Buffer.concat(chunks)), { headers: { 'content-type': String(req.headers['content-type']) } }).formData();
        const file = form.get('file') as File | null;
        uploads.push({ url: req.url ?? '', model: form.get('model') as string | null, language: form.get('language') as string | null, wav: Buffer.from(file ? await file.arrayBuffer() : new ArrayBuffer(0)) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: ' hello from the fake microphone ' }));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-dictation-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    await fs.mkdir(userData, { recursive: true });
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(
      path.join(userData, 'settings.json'),
      seedSettings(project, {
        binaries: await offlinePi(userData, [{ id: 'dictation', provider: 'fixture', displayName: 'Dictation fixture' }]),
        providers: [{ id: 'stt-fake', kind: 'openai-compatible', name: 'Fake speech server', baseUrl: `http://127.0.0.1:${port}/v1`, hasApiKey: false, models: [], enabled: true }],
        dictation: { engine: 'cloud', cloud: { provider: 'stt-fake', model: 'fake-whisper' }, local: { model: 'base.en', compute: 'cpu', idleMinutes: 5 }, language: 'en' }
      })
    );
    const session: SessionMeta = {
      id: 's_dictation',
      title: 'Dictation',
      createdAt: T,
      updatedAt: T,
      config: { harness: 'pi', projectRoot: project, permissionMode: 'ask' },
      cwd: project,
      status: 'idle',
      harnessRef: {},
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
    };
    await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify([session]));
    const questionRequest: ApprovalRequest = {
      id: 'ap_dictation',
      sessionId: session.id,
      harness: 'claude',
      kind: 'question',
      title: 'Claude has a question',
      toolName: 'AskUserQuestion',
      options: [{ id: 'allow', label: 'Answer', kind: 'allow' }, { id: 'deny', label: 'Skip', kind: 'deny' }],
      questions: [{
        id: 'env',
        question: 'Which environment?',
        allowOther: true,
        options: [
          { label: 'staging', description: 'Test safely before shipping to customers.' },
          { label: 'production', description: 'Ship directly to all customers.' }
        ]
      }],
      createdAt: T + 1
    };
    const seededItems: TranscriptItem[] = [{ id: 'ap_dictation', kind: 'approval', ts: T + 1, request: questionRequest }];
    await fs.mkdir(path.join(userData, 'sessions', session.id), { recursive: true });
    await fs.writeFile(path.join(userData, 'sessions', session.id, 'transcript.jsonl'), seededItems.map((i) => JSON.stringify(i)).join('\n') + '\n');

    const packaged = process.env.HARNESS_E2E_EXE;
    // Chromium's fake capture device and auto-accepted permission prompt: a real getUserMedia, no hardware.
    // The fixture never reads real credentials; avoid prompting for the macOS login Keychain.
    const media = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : [])];
    app = await electron.launch({
      executablePath: packaged || (require('electron') as string),
      args: packaged ? [`--user-data-dir=${userData}`, ...media] : [path.join(root, 'out', 'main', 'index.js'), `--user-data-dir=${userData}`, ...media],
      env: isolatedEnv(userData, { PI_CODING_AGENT_DIR: path.join(userData, 'pi') }),
      timeout: 60_000
    });
    const win: Page = await app.firstWindow();
    await win.waitForSelector('.brand', { timeout: 60_000 });
    await expectQuietWindow(app);

    const box = win.locator('.composer textarea');
    await box.fill('Please');
    const options = win.getByRole('button', { name: 'Composer options', exact: true });
    const engine = win.getByTestId('dictation-engine');
    expect(await engine.count()).toBe(0);
    expect(await options.getAttribute('aria-haspopup')).toBe('menu');
    expect(await options.getAttribute('aria-expanded')).toBe('false');
    await options.focus();
    await win.keyboard.press('Enter');
    await expect.poll(() => engine.innerText()).toBe('Voice: Cloud');
    expect(await engine.getAttribute('role')).toBe('menuitem');
    expect(await engine.getAttribute('data-engine')).toBe('cloud');
    expect(await options.getAttribute('aria-expanded')).toBe('true');
    await expect.poll(() => engine.evaluate((element) => element === document.activeElement)).toBe(true);
    await win.keyboard.press('Escape');
    expect(await options.getAttribute('aria-expanded')).toBe('false');
    expect(await options.evaluate((element) => element === document.activeElement)).toBe(true);

    // Opening options leaves capture running; a disabled engine cannot switch or dismiss the menu.
    const mic = win.getByTestId('dictation-mic');
    expect(await mic.getAttribute('data-engine')).toBe('cloud');
    expect(await mic.getByTestId('dictation-mode-label').innerText()).toBe('Cloud');
    expect(await mic.locator('[data-icon="cloud"]').count()).toBe(1);
    const cloudMicColor = await mic.evaluate((el) => getComputedStyle(el).color);
    const shots = path.join(root, 'tests', 'artifacts');
    await fs.mkdir(shots, { recursive: true });
    await win.locator('.composer-box').screenshot({ path: path.join(shots, 'composer-voice-cloud.png') });
    // Hold device acquisition just for this click, then continue into Chromium's real recorder.
    const openMic = await win.evaluateHandle(() => {
      const devices = navigator.mediaDevices;
      const original = devices.getUserMedia;
      let open!: () => void;
      const gate = new Promise<void>((resolve) => { open = resolve; });
      devices.getUserMedia = async (constraints) => {
        devices.getUserMedia = original;
        await gate;
        return original.call(devices, constraints);
      };
      return open;
    });
    await mic.click();
    await mic.getByText('Starting mic…', { exact: true }).waitFor();
    expect(await mic.getAttribute('aria-label')).toBe('Starting mic…');
    expect(await mic.getAttribute('aria-pressed')).toBe('false');
    expect(await mic.getByTestId('dictation-clock').count()).toBe(0);
    await win.locator('.composer-box').screenshot({ path: path.join(shots, 'composer-voice-starting.png') });
    await openMic.evaluate((open) => open());
    await openMic.dispose();
    await expect.poll(() => mic.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('true');
    expect(await mic.getByText('Starting mic…', { exact: true }).count()).toBe(0);
    await options.click();
    expect(await engine.isDisabled()).toBe(true);
    await engine.locator('.menu-item-label').dispatchEvent('click');
    expect(await options.getAttribute('aria-expanded')).toBe('true');
    expect(await mic.getAttribute('aria-pressed')).toBe('true');
    await win.getByTestId('dictation-clock').waitFor();
    await win.getByRole('menuitem', { name: 'Discard recording', exact: true }).click();
    await expect.poll(() => mic.getAttribute('aria-pressed')).toBe('false');
    expect(await options.getAttribute('aria-expanded')).toBe('false');
    expect(await box.inputValue()).toBe('Please');
    expect(uploads).toHaveLength(0);

    await mic.click();
    await expect.poll(() => mic.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('true');
    await win.getByTestId('dictation-clock').waitFor();
    // Long enough for MediaRecorder to flush a few chunks of the fake tone.
    await win.waitForTimeout(1500);
    await mic.click();

    await expect.poll(() => box.inputValue(), { timeout: 30_000 }).toBe('Please hello from the fake microphone');
    expect(uploads).toHaveLength(1);
    const [upload] = uploads;
    expect(upload.url).toBe('/v1/audio/transcriptions');
    expect(upload.model).toBe('fake-whisper');
    expect(upload.language).toBe('en');
    // A 16 kHz, mono, 16-bit PCM WAV of roughly the recorded length.
    expect(upload.wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(upload.wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(upload.wav.readUInt16LE(20)).toBe(1);
    expect(upload.wav.readUInt16LE(22)).toBe(1);
    expect(upload.wav.readUInt32LE(24)).toBe(16_000);
    expect(upload.wav.readUInt16LE(34)).toBe(16);
    const seconds = upload.wav.readUInt32LE(40) / 32_000;
    expect(seconds).toBeGreaterThan(0.8);
    expect(seconds).toBeLessThan(15);
    // Dictation fills the draft; nothing reached the agent.
    expect(await win.locator('.transcript .msg').count()).toBe(0);
    expect(await mic.getAttribute('aria-pressed')).toBe('false');

    // Pressing Send while recording (even on an empty draft) stops, transcribes and sends in one step.
    await box.fill('');
    const sendBtn = win.getByRole('button', { name: 'Send', exact: true });
    expect(await sendBtn.isDisabled()).toBe(true);
    await mic.click();
    await expect.poll(() => mic.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('true');
    expect(await sendBtn.isDisabled()).toBe(false);
    expect(await sendBtn.getAttribute('title')).toBe('Stop dictating and send (Enter)');
    await win.waitForTimeout(1500);
    await sendBtn.click();
    await expect.poll(() => win.locator('.transcript .msg-user').first().innerText(), { timeout: 30_000 }).toContain('hello from the fake microphone');
    expect(await box.inputValue()).toBe('');
    expect(uploads).toHaveLength(2);

    // Structured harness question cards also offer dictation for custom answers and additional context.
    const card = win.locator('.approval.pending');
    const answerMic = card.getByTestId('question-dictation-env');
    const noteMic = card.getByTestId('question-note-dictation');
    expect(await answerMic.getAttribute('data-engine')).toBe('cloud');
    expect(await answerMic.getByTestId('dictation-mode-label').innerText()).toBe('Cloud');
    expect(await noteMic.getAttribute('data-engine')).toBe('cloud');
    await card.screenshot({ path: path.join(shots, 'question-card-dictation-cloud.png') });

    await answerMic.click();
    await expect.poll(() => answerMic.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('true');
    expect(await noteMic.isDisabled()).toBe(true);
    await win.waitForTimeout(1500);
    await answerMic.click();
    const answerInput = card.getByRole('textbox', { name: 'Type an answer' });
    await expect.poll(() => answerInput.inputValue(), { timeout: 30_000 }).toBe('hello from the fake microphone');
    expect(await noteMic.isDisabled()).toBe(false);

    await noteMic.click();
    await expect.poll(() => noteMic.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('true');
    await win.waitForTimeout(1500);
    await noteMic.click();
    const noteInput = card.getByRole('textbox', { name: 'Additional context (optional)' });
    await expect.poll(() => noteInput.inputValue(), { timeout: 30_000 }).toBe('hello from the fake microphone');
    expect(uploads).toHaveLength(4);

    // New Session's first prompt shares the same dictation and file drag-and-drop flow.
    await openNewSession(win);
    const dialog = win.getByRole('dialog', { name: /^New session/i });
    const firstPrompt = dialog.getByRole('textbox', { name: 'First prompt (optional)', exact: true });
    await firstPrompt.fill('Review');

    const dropped = await win.evaluateHandle(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(['dialog drop'], 'dropped-in-dialog.txt', { type: 'text/plain' }));
      return dt;
    });
    await dialog.dispatchEvent('dragover', { dataTransfer: dropped });
    await dialog.getByTestId('file-drop-overlay').waitFor();
    await dialog.dispatchEvent('drop', { dataTransfer: dropped });
    await dialog.getByText('dropped-in-dialog.txt', { exact: true }).waitFor();
    expect(await dialog.getByTestId('file-drop-overlay').count()).toBe(0);

    const dialogMic = dialog.getByTestId('dictation-mic');
    expect(await dialogMic.getAttribute('data-engine')).toBe('cloud');
    expect(await dialogMic.getByTestId('dictation-mode-label').innerText()).toBe('Cloud');
    await dialogMic.click();
    await expect.poll(() => dialogMic.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('true');
    await dialog.getByTestId('dictation-clock').waitFor();
    await win.waitForTimeout(1500);
    await dialogMic.click();

    await expect.poll(() => firstPrompt.inputValue(), { timeout: 30_000 }).toBe('Review hello from the fake microphone');
    expect(uploads).toHaveLength(5);
    expect(await dialogMic.getAttribute('aria-pressed')).toBe('false');

    const dialogOptions = dialog.getByRole('button', { name: 'Prompt options', exact: true });
    await dialogOptions.click();
    await expect.poll(() => dialog.getByTestId('dictation-engine').innerText()).toBe('Voice: Cloud');
    await dialog.getByRole('menuitem', { name: 'Attach files', exact: true }).waitFor();
    await win.keyboard.press('Escape');
    expect(await dialogOptions.getAttribute('aria-expanded')).toBe('false');
    // Escape closed the menu, not the dialog itself.
    expect(await dialog.isVisible()).toBe(true);

    await dialog.screenshot({ path: path.join(shots, 'new-session-unified-prompt.png') });
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await dialog.waitFor({ state: 'detached', timeout: 15_000 });

    // The menu saves the engine. No local model is downloaded here, so Settings → Voice opens
    // with the download offered instead of a mic that would fail on the next click.
    await options.click();
    await win.getByRole('menuitem', { name: 'Voice: Cloud', exact: true }).click();
    await win.getByTestId('voice-settings').waitFor({ timeout: 15_000 });
    const saved = async () => JSON.parse(await fs.readFile(path.join(userData, 'settings.json'), 'utf8')).dictation;
    await expect.poll(async () => (await saved()).engine).toBe('local');
    const localStatus = await win.evaluate(() => window.harness.invoke('dictation:status', undefined));
    if (localStatus.supported) {
      await expect.poll(() => win.getByTestId('dictation-local-status').innerText(), { timeout: 15_000 }).toMatch(/Download \(\d+ MB\)/);
    } else {
      // Platforms without a pinned build explain that limitation instead of offering a download.
      expect(localStatus.detail).toBeTruthy();
      await win.getByRole('region', { name: 'Local transcription', exact: true }).getByText(localStatus.detail!, { exact: true }).waitFor();
      expect(await win.getByTestId('dictation-local-status').count()).toBe(0);
    }

    // Only the active engine's settings panel is shown, and the active card is clearly marked.
    const dictation = win.getByRole('region', { name: 'Dictation', exact: true });
    const cloud = win.getByRole('region', { name: 'Cloud transcription', exact: true });
    const local = win.getByRole('region', { name: 'Local transcription', exact: true });
    expect(await dictation.getAttribute('id')).toBe('voice-engine');
    expect(await local.count()).toBe(1);
    expect(await local.getAttribute('id')).toBe('voice-local');
    expect(await cloud.count()).toBe(0);

    const engines = dictation.getByRole('group', { name: 'Dictation engine' });
    const cloudCard = engines.getByTestId('voice-engine-cloud');
    const localCard = engines.getByTestId('voice-engine-local');
    expect(await localCard.getAttribute('aria-pressed')).toBe('true');
    expect(await cloudCard.getAttribute('aria-pressed')).toBe('false');
    expect(await localCard.innerText()).toContain('Active');
    expect(await cloudCard.innerText()).not.toContain('Active');

    await localCard.focus();
    await win.keyboard.press('Shift+Tab');
    expect(await cloudCard.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
    await win.keyboard.press('Tab');
    expect(await localCard.evaluate((element) => element.matches(':focus-visible'))).toBe(true);
    await win.locator('.settings').screenshot({ path: path.join(shots, 'settings-review-voice-local.png') });

    expect(await local.getByLabel(/^Model/).inputValue()).toBe('base.en');
    await local.getByLabel(/^Stop the server after/).selectOption('15');
    await expect.poll(async () => (await saved()).local.idleMinutes).toBe(15);

    // Return to the composer while Local is active: the mic visibly reflects Local with a distinct color and icon.
    await win.getByRole('button', { name: 'Back to workspace', exact: true }).click();
    await mic.waitFor();
    expect(await mic.getAttribute('data-engine')).toBe('local');
    expect(await mic.getByTestId('dictation-mode-label').innerText()).toBe('Local');
    expect(await mic.locator('[data-icon="cpu"]').count()).toBe(1);
    expect(await mic.locator('[data-icon="cloud"]').count()).toBe(0);
    expect(await card.getByTestId('question-dictation-env').getAttribute('data-engine')).toBe('local');
    expect(await card.getByTestId('question-note-dictation').getByTestId('dictation-mode-label').innerText()).toBe('Local');
    const localMicColor = await mic.evaluate((el) => getComputedStyle(el).color);
    expect(localMicColor).not.toBe(cloudMicColor);
    await win.locator('.composer-box').screenshot({ path: path.join(shots, 'composer-voice-local.png') });
    await card.screenshot({ path: path.join(shots, 'question-card-dictation-local.png') });

    // Switch back to Cloud from Settings → Voice: only Cloud settings show, and saved Local settings stay intact.
    await win.locator('.sidebar-bottom').getByRole('button', { name: 'Settings', exact: true }).click();
    await win.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Voice', exact: true }).click();
    await win.getByTestId('voice-settings').waitFor({ timeout: 15_000 });
    await cloudCard.click();
    await expect.poll(async () => (await saved()).engine).toBe('cloud');
    expect(await cloudCard.getAttribute('aria-pressed')).toBe('true');
    expect(await localCard.getAttribute('aria-pressed')).toBe('false');
    expect(await cloudCard.innerText()).toContain('Active');
    expect(await localCard.innerText()).not.toContain('Active');
    expect(await cloud.count()).toBe(1);
    expect(await cloud.getAttribute('id')).toBe('voice-cloud');
    expect(await local.count()).toBe(0);
    expect(await cloud.getByLabel(/^Provider/).inputValue()).toBe('stt-fake');
    await win.locator('.settings').screenshot({ path: path.join(shots, 'settings-review-voice-cloud.png') });
    expect(await saved()).toMatchObject({ cloud: { provider: 'stt-fake', model: 'fake-whisper' }, local: { model: 'base.en', compute: 'cpu', idleMinutes: 15 }, language: 'en' });

    // The fake device is now visible to enumerateDevices after successful capture. Choose it
    // through Sound and let native Chromium satisfy the exact device constraint on the next take.
    await win.getByRole('button', { name: 'Choose microphone in Sound', exact: true }).click();
    const picker = win.getByRole('combobox', { name: 'Microphone input', exact: true });
    expect(await picker.inputValue()).toBe('');
    const input = picker.locator('option:not([value=""])').first();
    await input.waitFor({ state: 'attached' });
    const selected = await input.getAttribute('value');
    expect(selected).toBeTruthy();
    await picker.selectOption(selected ?? '');
    const capturedIds = await win.evaluateHandle(() => {
      const ids: string[] = [];
      const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const stream = await capture(constraints);
        for (const track of stream.getAudioTracks()) ids.push(track.getSettings().deviceId ?? '');
        return stream;
      };
      return ids;
    });
    await win.getByRole('button', { name: 'Back to workspace', exact: true }).click();
    await mic.click();
    await expect.poll(() => mic.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('true');
    expect(await capturedIds.jsonValue()).toEqual([selected]);
    await options.click();
    await win.getByRole('menuitem', { name: 'Discard recording', exact: true }).click();
    await expect.poll(() => mic.getAttribute('aria-pressed')).toBe('false');

    // Enable Live transcription from Composer options: words stream into the draft BEFORE Stop is clicked.
    await options.click();
    const liveItem = win.getByTestId('dictation-live');
    await expect.poll(() => liveItem.innerText()).toBe('Live transcription: Off');
    await liveItem.click();
    await expect.poll(async () => (await saved()).live).toBe(true);

    const beforeLiveUploads = uploads.length;
    await box.fill('Live:');
    await mic.click();
    await expect.poll(() => mic.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('true');
    // Words arrive while the microphone is still open and recording.
    await expect.poll(() => box.inputValue(), { timeout: 20_000 }).toBe('Live: hello from the fake microphone');
    expect(await mic.getAttribute('aria-pressed')).toBe('true');
    expect(uploads.length).toBeGreaterThan(beforeLiveUploads);
    const liveUpload = uploads[beforeLiveUploads];
    expect(liveUpload.wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(liveUpload.wav.readUInt32LE(24)).toBe(16_000);
    // Stopping finalizes cleanly without duplicating the live text.
    await mic.click();
    await expect.poll(() => mic.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('false');
    expect(await box.inputValue()).toBe('Live: hello from the fake microphone');

    // Settings → Voice reflects the saved live toggle and lets the user turn it back off.
    await win.locator('.sidebar-bottom').getByRole('button', { name: 'Settings', exact: true }).click();
    await win.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Voice', exact: true }).click();
    await win.getByTestId('voice-settings').waitFor({ timeout: 15_000 });
    const liveToggle = win.getByLabel('Live transcription', { exact: true });
    expect(await liveToggle.isChecked()).toBe(true);
    await win.locator('label.toggle', { has: liveToggle }).click();
    await expect.poll(async () => (await saved()).live).toBe(false);
  }, 240_000);
});
