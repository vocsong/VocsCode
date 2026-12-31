/** Composer dictation: the mic records, main transcribes, and the transcript lands at the caret
 *  without being sent; the Composer options menu flips the saved engine and, when the local model is
 *  missing, takes the user to Settings → Voice. The microphone itself is stubbed (jsdom has none). */
/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const status = { supported: true, models: [] as string[], server: 'stopped', build: { id: 'win-x64-cpu', label: 'CPU', bytes: 1, installed: false } };
let transcribeFailure: string | null = null;
let transcribeGate: Promise<void> | null = null;
const defaultInvoke = async (channel: string, _req?: unknown): Promise<unknown> => {
  if (channel === 'dictation:transcribe') {
    if (transcribeGate) await transcribeGate;
    if (transcribeFailure) throw new Error(transcribeFailure);
    return { text: 'login bug', engine: 'cloud', ms: 12 };
  }
  if (channel === 'dictation:status') return status;
  if (channel === 'dictation:cloudModels') return { models: [] };
  if (channel === 'settings:update') return {};
  return { ok: true };
};
const invokeMock = vi.fn(defaultInvoke);
(window as unknown as { harness: unknown }).harness = {
  platform: 'win32',
  invoke: invokeMock,
  on: vi.fn().mockReturnValue(() => undefined)
};

const { recording, startRecording } = vi.hoisted(() => {
  const recording = { stop: vi.fn(async (): Promise<Uint8Array | null> => new Uint8Array([82, 73, 70, 70, 1, 2, 3])), cancel: vi.fn(), level: () => 0.5 };
  return { recording, startRecording: vi.fn(async () => recording) };
});
vi.mock('../src/renderer/src/dictation', async (original) => ({ ...(await original<typeof import('../src/renderer/src/dictation')>()), startRecording }));

import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { Composer } from '../src/renderer/src/components/Composer';
import { DictationControl } from '../src/renderer/src/components/DictationControl';
import { VoiceSection } from '../src/renderer/src/components/VoiceSettings';
import { MenuItem } from '../src/renderer/src/components/ui';
import { useStore } from '../src/renderer/src/store';
import { DEFAULT_DICTATION } from '../src/shared/dictation';
import type { AppSettings, SessionMeta } from '../src/shared/types';

const session = {
  id: 's1',
  title: 't',
  createdAt: 0,
  updatedAt: 0,
  cwd: '.',
  status: 'idle',
  harnessRef: {},
  usage: { costUsd: 0, inputTokens: 0, outputTokens: 0, turns: 0 },
  config: { harness: 'claude', cwd: '.', projectRoot: '.', permissionMode: 'ask' }
} as unknown as SessionMeta;

const settings = (engine: 'cloud' | 'local', live = false) =>
  ({ providers: [{ id: 'openrouter', kind: 'openrouter', name: 'OpenRouter', hasApiKey: true, models: [], enabled: true }], dictation: { ...DEFAULT_DICTATION, engine, live } }) as unknown as AppSettings;

function mount(engine: 'cloud' | 'local' = 'cloud', live = false) {
  useStore.setState({ settings: settings(engine, live), toasts: [], view: 'chat', drafts: {} });
  const view = render(<Composer session={session} />);
  const ta = view.container.querySelector('textarea') as HTMLTextAreaElement;
  const mic = view.getByTestId('dictation-mic');
  return { ...view, ta, mic };
}

afterEach(cleanup);

beforeEach(() => {
  transcribeFailure = null;
  transcribeGate = null;
  startRecording.mockImplementation(async () => recording);
  recording.cancel.mockClear();
  invokeMock.mockClear();
  invokeMock.mockImplementation(defaultInvoke);
  startRecording.mockClear();
  recording.stop.mockClear();
});

describe('composer dictation', () => {
  it('records, transcribes in main and puts the text at the caret without sending it', async () => {
    const { ta, mic, getByTestId } = mount();
    fireEvent.change(ta, { target: { value: 'fix the' } });
    ta.setSelectionRange(7, 7);

    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    expect(startRecording).toHaveBeenCalledTimes(1);
    expect(getByTestId('dictation-clock').textContent).toBe('0:00');

    fireEvent.click(mic);
    await waitFor(() => expect(ta.value).toBe('fix the login bug'));
    expect(invokeMock).toHaveBeenCalledWith('dictation:transcribe', { audio: btoa('RIFF\x01\x02\x03') });
    expect(invokeMock).not.toHaveBeenCalledWith('sessions:send', expect.anything());
    expect(mic.getAttribute('aria-pressed')).toBe('false');
  });

  it('enables Send while recording an empty draft, then stops, transcribes and sends on click', async () => {
    let release: () => void = () => undefined;
    transcribeGate = new Promise((r) => (release = r));
    const { ta, mic, getByRole } = mount();
    const sendBtn = getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);

    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    expect(sendBtn.disabled).toBe(false);
    expect(sendBtn.getAttribute('title')).toBe('Stop dictating and send (Enter)');

    fireEvent.click(sendBtn);
    await waitFor(() => expect(sendBtn.disabled).toBe(true));
    expect(invokeMock).toHaveBeenCalledWith('dictation:transcribe', { audio: btoa('RIFF\x01\x02\x03') });
    expect(invokeMock).not.toHaveBeenCalledWith('sessions:send', expect.anything());

    await act(async () => release());
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('sessions:send', {
      id: 's1',
      input: { text: 'login bug', images: undefined, files: undefined, mode: 'now' }
    }));
    expect(ta.value).toBe('');
    expect(mic.getAttribute('aria-pressed')).toBe('false');
  });

  it('stops recording, merges at the caret and sends when pressing Enter in the composer', async () => {
    const { ta, mic } = mount();
    fireEvent.change(ta, { target: { value: 'fix the' } });
    ta.setSelectionRange(7, 7);

    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));

    fireEvent.keyDown(ta, { key: 'Enter' });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('sessions:send', {
      id: 's1',
      input: { text: 'fix the login bug', images: undefined, files: undefined, mode: 'now' }
    }));
    expect(ta.value).toBe('');
  });

  it('does not send and keeps the draft when Send-while-recording hears silence or fails transcription', async () => {
    recording.stop.mockResolvedValueOnce(null);
    const { ta, mic, getByRole } = mount();
    fireEvent.change(ta, { target: { value: 'keep draft' } });
    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(useStore.getState().toasts.map((t) => t.text)).toContain('Nothing was heard — check the microphone and speak a little longer.'));
    expect(invokeMock).not.toHaveBeenCalledWith('sessions:send', expect.anything());
    expect(ta.value).toBe('keep draft');

    transcribeFailure = 'Transcription failed';
    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(useStore.getState().toasts.some((t) => t.kind === 'error' && t.text === 'Transcription failed')).toBe(true));
    expect(invokeMock).not.toHaveBeenCalledWith('sessions:send', expect.anything());
    expect(ta.value).toBe('keep draft');
  });

  it('saves into the draft without sending if the composer unmounts while transcribing after Send', async () => {
    let release: () => void = () => undefined;
    transcribeGate = new Promise((r) => (release = r));
    const { ta, mic, getByRole, unmount } = mount();
    fireEvent.change(ta, { target: { value: 'fix the' } });
    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('dictation:transcribe', expect.anything()));
    unmount();
    await act(async () => release());
    await waitFor(() => expect(useStore.getState().drafts['s1']).toBe('fix the login bug'));
    expect(invokeMock).not.toHaveBeenCalledWith('sessions:send', expect.anything());
  });

  it('toggles from the keyboard with Ctrl+Shift+Space in the composer', async () => {
    const { ta, mic } = mount();
    fireEvent.keyDown(ta, { code: 'Space', key: ' ', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.keyDown(ta, { code: 'Space', key: ' ', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(ta.value).toBe('login bug'));
    expect(startRecording).toHaveBeenCalledTimes(1);
  });

  it('sends nothing for a silent clip and says why', async () => {
    recording.stop.mockResolvedValueOnce(null);
    const { mic } = mount();
    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(mic);
    await waitFor(() => expect(useStore.getState().toasts.map((t) => t.text)).toContain('Nothing was heard — check the microphone and speak a little longer.'));
    expect(invokeMock).not.toHaveBeenCalledWith('dictation:transcribe', expect.anything());
  });

  it('keeps the draft and shows the engine error when transcription fails', async () => {
    transcribeFailure = 'Add an API key for OpenRouter under Settings → Providers & keys to dictate with it, or switch dictation to Local.';
    const { ta, mic } = mount();
    fireEvent.change(ta, { target: { value: 'draft' } });
    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(mic);
    await waitFor(() => expect(useStore.getState().toasts.some((t) => t.kind === 'error' && t.text.startsWith('Add an API key for OpenRouter'))).toBe(true));
    expect(ta.value).toBe('draft');
  });

  it('closes the microphone when the composer goes away while it is still opening', async () => {
    let open: (r: typeof recording) => void = () => undefined;
    startRecording.mockImplementationOnce(() => new Promise((resolve) => (open = resolve)));
    const { mic, unmount } = mount();
    fireEvent.click(mic);
    await waitFor(() => expect(startRecording).toHaveBeenCalledTimes(1));
    unmount(); // switched sessions while the permission prompt was up
    await act(async () => open(recording));
    expect(recording.cancel).toHaveBeenCalledTimes(1);
  });

  it("keeps a transcript that arrives after switching sessions in that session's draft", async () => {
    let release: () => void = () => undefined;
    transcribeGate = new Promise((r) => (release = r));
    const { ta, mic, unmount } = mount();
    fireEvent.change(ta, { target: { value: 'fix the' } });
    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(mic);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('dictation:transcribe', expect.anything()));
    unmount();
    await act(async () => release());
    await waitFor(() => expect(useStore.getState().drafts['s1']).toBe('fix the login bug'));
  });

  it('flips the saved engine from the options menu, and opens Settings → Voice when the local model is missing', async () => {
    const { getByTestId, getByRole, queryByTestId } = mount('cloud');
    expect(queryByTestId('dictation-engine')).toBeNull();
    fireEvent.click(getByRole('button', { name: 'Composer options' }));
    const chip = getByTestId('dictation-engine');
    expect(chip.textContent).toBe('Voice: Cloud');
    expect(chip.getAttribute('role')).toBe('menuitem');
    expect(chip.getAttribute('data-engine')).toBe('cloud');
    expect(chip.getAttribute('title')).toContain('Dictating with OpenRouter (cloud)');

    await act(async () => {
      fireEvent.click(chip);
    });
    expect(invokeMock).toHaveBeenCalledWith('settings:update', { dictation: { ...DEFAULT_DICTATION, engine: 'local' } });
    await waitFor(() => expect(useStore.getState().view).toBe('settings'));
    expect(useStore.getState().toasts.map((t) => t.text)).toContain('Large v3 Turbo, quantized model is not downloaded yet. Opening Settings → Voice.');
  });

  it('switches back to cloud without asking anything of the local engine', async () => {
    const { getByTestId, getByRole, queryByRole } = mount('local');
    fireEvent.click(getByRole('button', { name: 'Composer options' }));
    const chip = getByTestId('dictation-engine');
    expect(chip.textContent).toBe('Voice: Local');
    expect(chip.getAttribute('data-engine')).toBe('local');
    await act(async () => {
      fireEvent.click(chip);
    });
    expect(invokeMock).toHaveBeenCalledWith('settings:update', { dictation: { ...DEFAULT_DICTATION, engine: 'cloud' } });
    expect(invokeMock).not.toHaveBeenCalledWith('dictation:status', undefined);
    expect(queryByRole('menu')).toBeNull();
  });

  it('exposes an accessible keyboard menu and restores focus on Escape', () => {
    const { getByRole } = mount();
    const options = getByRole('button', { name: 'Composer options' });
    expect(options.getAttribute('title')).toBe('Composer options');
    expect(options.getAttribute('aria-haspopup')).toBe('menu');
    expect(options.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(options);
    expect(options.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(getByRole('menuitem', { name: 'Voice: Cloud' }));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(options.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(options);
  });

  it('keeps the mic mounted and the menu open when its disabled engine is clicked, then discards without transcribing', async () => {
    const { mic, ta, getByRole, getByTestId, queryByRole } = mount();
    fireEvent.change(ta, { target: { value: 'keep this draft' } });
    fireEvent.click(mic);
    await waitFor(() => expect(mic.getAttribute('aria-pressed')).toBe('true'));
    expect(queryByRole('menuitem', { name: 'Discard recording' })).toBeNull();
    fireEvent.click(getByRole('button', { name: 'Composer options' }));
    const engine = getByRole('menuitem', { name: 'Voice: Cloud' }) as HTMLButtonElement;
    expect(engine.disabled).toBe(true);
    // Browsers can bubble clicks from descendants of disabled buttons.
    fireEvent.click(engine.querySelector('span')!);
    expect(getByRole('menu')).toBeTruthy();
    expect(getByTestId('dictation-mic')).toBe(mic);
    expect(mic.getAttribute('aria-pressed')).toBe('true');
    expect(getByTestId('dictation-clock').textContent).toBe('0:00');
    expect(invokeMock).not.toHaveBeenCalledWith('settings:update', expect.anything());
    fireEvent.click(getByRole('menuitem', { name: 'Discard recording' }));
    expect(recording.cancel).toHaveBeenCalledTimes(1);
    expect(recording.stop).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalledWith('dictation:transcribe', expect.anything());
    expect(mic.getAttribute('aria-pressed')).toBe('false');
    expect(ta.value).toBe('keep this draft');
    expect(queryByRole('menu')).toBeNull();
  });

  it('disables switching while opening the mic and while transcribing', async () => {
    let open: (r: typeof recording) => void = () => undefined;
    let release: () => void = () => undefined;
    startRecording.mockImplementationOnce(() => new Promise((resolve) => (open = resolve)));
    transcribeGate = new Promise((resolve) => (release = resolve));
    const { mic, getByRole } = mount();
    fireEvent.click(mic);
    fireEvent.click(getByRole('button', { name: 'Composer options' }));
    expect((getByRole('menuitem', { name: 'Voice: Cloud' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => open(recording));
    fireEvent.click(mic);
    expect((getByRole('menuitem', { name: 'Voice: Cloud' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => release());
    expect((getByRole('menuitem', { name: 'Voice: Cloud' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows distinct Cloud and Local indicators on the composer mic across idle, recording and transcribing', async () => {
    let release: () => void = () => undefined;
    transcribeGate = new Promise((r) => (release = r));

    const cloud = mount('cloud');
    expect(cloud.mic.getAttribute('data-engine')).toBe('cloud');
    expect(cloud.mic.getAttribute('aria-label')).toBe('Start dictation (Cloud)');
    expect(cloud.mic.getAttribute('title')).toContain('OpenRouter (Cloud)');
    expect(cloud.getByTestId('dictation-mode-label').textContent).toBe('Cloud');
    expect(cloud.mic.querySelector('[data-icon="cloud"]')).toBeTruthy();
    expect(cloud.mic.querySelector('[data-icon="cpu"]')).toBeNull();
    cleanup();

    const local = mount('local');
    expect(local.mic.getAttribute('data-engine')).toBe('local');
    expect(local.mic.getAttribute('aria-label')).toBe('Start dictation (Local)');
    expect(local.mic.getAttribute('title')).toContain('Large v3 Turbo, quantized (Local)');
    expect(local.getByTestId('dictation-mode-label').textContent).toBe('Local');
    expect(local.mic.querySelector('[data-icon="cpu"]')).toBeTruthy();
    expect(local.mic.querySelector('[data-icon="cloud"]')).toBeNull();

    fireEvent.click(local.mic);
    await waitFor(() => expect(local.mic.getAttribute('aria-pressed')).toBe('true'));
    expect(local.mic.getAttribute('aria-label')).toBe('Stop dictation (Local)');
    expect(local.getByTestId('dictation-mode-label').textContent).toBe('Local');

    fireEvent.click(local.mic);
    await waitFor(() => expect(local.mic.getAttribute('aria-label')).toBe('Transcribing dictation (Local)'));
    expect(local.getByTestId('dictation-mode-label').textContent).toBe('Local');
    await act(async () => release());
    await waitFor(() => expect(local.mic.getAttribute('aria-label')).toBe('Start dictation (Local)'));
  });

  it('renders injected composer actions after the voice items with keyboard navigation', () => {
    useStore.setState({ settings: settings('cloud') });
    const attach = vi.fn();
    const { getByRole, getAllByRole } = render(<DictationControl onText={() => undefined} menuItems={(close) => <MenuItem onClick={() => { close(); attach(); }}>Attach files</MenuItem>} />);
    fireEvent.click(getByRole('button', { name: 'Composer options' }));
    const items = getAllByRole('menuitem');
    expect(items.map((item) => item.textContent)).toEqual(['Voice: Cloud', 'Live transcription: Off', 'Attach files']);
    fireEvent.keyDown(items[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[1]);
    fireEvent.keyDown(items[1], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(items[2]);
    fireEvent.click(items[2]);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it('streams words into the composer while live recording, finalizes on stop, sends once, and restores on discard', async () => {
    vi.useFakeTimers();
    try {
      let endSample = 0;
      const trailingSilenceMs = 0;
      const speechAfter = true;
      const liveRec = {
        ...recording,
        slice: vi.fn(() => ({ wav: new Uint8Array([82, 73, 70, 70, 9, 9]), endSample, trailingSilenceMs })),
        hasSpeechSince: vi.fn(() => speechAfter),
        stop: vi.fn(async () => new Uint8Array([82, 73, 70, 70, 9, 9])),
        cancel: vi.fn()
      };
      startRecording.mockImplementation(async () => liveRec);

      const replies = ['hello', 'hello world', 'hello world now'];
      invokeMock.mockImplementation(async (channel: string) => {
        if (channel === 'dictation:transcribe') return { text: replies.shift() ?? 'hello world now', engine: 'local', ms: 10 };
        if (channel === 'dictation:status') return status;
        if (channel === 'settings:update') return {};
        return { ok: true };
      });

      const { ta, mic, getByRole } = mount('local', true);
      fireEvent.change(ta, { target: { value: 'Draft:' } });
      ta.setSelectionRange(6, 6);

      fireEvent.click(mic);
      await act(async () => { await Promise.resolve(); });
      expect(mic.getAttribute('aria-pressed')).toBe('true');

      // Speech arrives while still recording -> words stream into textarea before Stop.
      endSample = 16_000;
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(ta.value).toBe('Draft: hello');

      endSample = 32_000;
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(ta.value).toBe('Draft: hello world');

      // Stop finalizes the trailing speech cleanly without duplicating "hello world".
      endSample = 40_000;
      fireEvent.click(mic);
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(ta.value).toBe('Draft: hello world now');
      expect(mic.getAttribute('aria-pressed')).toBe('false');
      expect(invokeMock).not.toHaveBeenCalledWith('sessions:send', expect.anything());

      // Start again, stream text, then Send -> sends once with no duplication.
      replies.push('ship it', 'ship it today');
      endSample = 0;
      fireEvent.change(ta, { target: { value: 'Please' } });
      ta.setSelectionRange(6, 6);
      fireEvent.click(mic);
      await act(async () => { await Promise.resolve(); });
      endSample = 16_000;
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(ta.value).toBe('Please ship it');
      endSample = 28_000;
      fireEvent.click(getByRole('button', { name: 'Send' }));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(invokeMock).toHaveBeenCalledWith('sessions:send', {
        id: 's1',
        input: { text: 'Please ship it today', images: undefined, files: undefined, mode: 'now' }
      });
      expect(ta.value).toBe('');

      // Start again, stream text, then Discard -> restores the original draft.
      replies.push('discard me');
      endSample = 0;
      fireEvent.change(ta, { target: { value: 'keep me' } });
      ta.setSelectionRange(7, 7);
      fireEvent.click(mic);
      await act(async () => { await Promise.resolve(); });
      endSample = 16_000;
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(ta.value).toBe('keep me discard me');
      fireEvent.click(getByRole('button', { name: 'Composer options' }));
      fireEvent.click(getByRole('menuitem', { name: 'Discard recording' }));
      expect(ta.value).toBe('keep me');
      expect(liveRec.cancel).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('seals the live span when final stop transcription throws so the next dictation never wipes prior words', async () => {
    vi.useFakeTimers();
    try {
      let endSample = 0;
      const liveRec = {
        ...recording,
        slice: vi.fn(() => ({ wav: new Uint8Array([82, 73, 70, 70, 9, 9]), endSample, trailingSilenceMs: 0 })),
        hasSpeechSince: vi.fn(() => true),
        stop: vi.fn(async () => new Uint8Array([82, 73, 70, 70, 9, 9])),
        cancel: vi.fn()
      };
      startRecording.mockImplementation(async () => liveRec);

      let calls = 0;
      invokeMock.mockImplementation(async (channel: string) => {
        if (channel === 'dictation:transcribe') {
          calls++;
          if (calls === 1) return { text: 'hello world', engine: 'local', ms: 10 };
          if (calls === 2) throw new Error('whisper timeout');
          return { text: 'next take', engine: 'local', ms: 10 };
        }
        return { ok: true };
      });

      const { ta, mic } = mount('local', true);
      fireEvent.change(ta, { target: { value: 'Draft:' } });
      ta.setSelectionRange(6, 6);

      fireEvent.click(mic);
      await act(async () => { await Promise.resolve(); });
      endSample = 16_000;
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(ta.value).toBe('Draft: hello world');

      // Stop fails on final pass -> streamed text stays in draft and live span is sealed.
      endSample = 32_000;
      fireEvent.click(mic);
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      expect(ta.value).toBe('Draft: hello world');
      expect(useStore.getState().toasts.some((t) => t.kind === 'error' && t.text === 'whisper timeout')).toBe(true);

      // Starting a second dictation appends after "hello world" instead of replacing it.
      endSample = 0;
      ta.setSelectionRange(ta.value.length, ta.value.length);
      fireEvent.click(mic);
      await act(async () => { await Promise.resolve(); });
      endSample = 16_000;
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(ta.value).toBe('Draft: hello world next take');
    } finally {
      vi.useRealTimers();
    }
  });

  it('toggles live transcription from Composer options and Settings → Voice', () => {
    const { getByRole, getByTestId } = mount('local', false);
    fireEvent.click(getByRole('button', { name: 'Composer options' }));
    const liveItem = getByTestId('dictation-live');
    expect(liveItem.textContent).toBe('Live transcription: Off');
    fireEvent.click(liveItem);
    expect(invokeMock).toHaveBeenCalledWith('settings:update', { dictation: { ...DEFAULT_DICTATION, engine: 'local', live: true } });

    cleanup();
    invokeMock.mockClear();
    const view = render(<VoiceSection settings={settings('local', false)} />);
    const toggle = view.getByLabelText('Live transcription') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect(invokeMock).toHaveBeenCalledWith('settings:update', { dictation: { ...DEFAULT_DICTATION, engine: 'local', live: true } });
  });
});

describe('VoiceSection settings', () => {
  it('shows only cloud settings and highlights Cloud as active when engine is cloud', async () => {
    const view = render(<VoiceSection settings={settings('cloud')} />);
    expect(view.getByTestId('voice-settings').getAttribute('data-engine')).toBe('cloud');

    const cloudCard = view.getByTestId('voice-engine-cloud');
    const localCard = view.getByTestId('voice-engine-local');
    expect(cloudCard.getAttribute('aria-pressed')).toBe('true');
    expect(localCard.getAttribute('aria-pressed')).toBe('false');
    expect(within(cloudCard).getByText('Active')).toBeTruthy();
    expect(within(localCard).queryByText('Active')).toBeNull();

    expect(view.getByRole('region', { name: 'Cloud transcription' })).toBeTruthy();
    expect(view.queryByRole('region', { name: 'Local transcription' })).toBeNull();
    expect(view.getByLabelText(/^Provider/)).toBeTruthy();
    expect(view.queryByLabelText(/^Stop the server after/)).toBeNull();

    fireEvent.click(localCard);
    expect(invokeMock).toHaveBeenCalledWith('settings:update', { dictation: { ...DEFAULT_DICTATION, engine: 'local' } });
    await act(async () => {});
  });

  it('shows only local settings and highlights Local as active when engine is local', async () => {
    const view = render(<VoiceSection settings={settings('local')} />);
    expect(view.getByTestId('voice-settings').getAttribute('data-engine')).toBe('local');

    const cloudCard = view.getByTestId('voice-engine-cloud');
    const localCard = view.getByTestId('voice-engine-local');
    expect(cloudCard.getAttribute('aria-pressed')).toBe('false');
    expect(localCard.getAttribute('aria-pressed')).toBe('true');
    expect(within(cloudCard).queryByText('Active')).toBeNull();
    expect(within(localCard).getByText('Active')).toBeTruthy();

    expect(view.queryByRole('region', { name: 'Cloud transcription' })).toBeNull();
    expect(view.getByRole('region', { name: 'Local transcription' })).toBeTruthy();
    expect(view.queryByLabelText(/^Provider/)).toBeNull();
    expect(view.getByLabelText(/^Stop the server after/)).toBeTruthy();

    await waitFor(() => expect(view.getByTestId('dictation-local-status')).toBeTruthy());

    fireEvent.click(cloudCard);
    expect(invokeMock).toHaveBeenCalledWith('settings:update', { dictation: { ...DEFAULT_DICTATION, engine: 'cloud' } });
  });
});

describe('Freefall desktop handoff', () => {
  afterEach(() => { delete window.vocsMacControl; });

  it('opens the companion without sending or passing the draft and preserves native dictation', async () => {
    const launch = vi.fn(async () => ({ ok: true as const }));
    window.vocsMacControl = { launch };
    const { ta, mic, getByRole } = mount();
    fireEvent.change(ta, { target: { value: 'keep this private draft' } });
    fireEvent.click(getByRole('button', { name: 'Composer options' }));
    fireEvent.click(getByRole('menuitem', { name: /Open Freefall/ }));
    await waitFor(() => expect(launch).toHaveBeenCalledExactlyOnceWith());
    expect(ta.value).toBe('keep this private draft');
    expect(mic).toBeTruthy();
    expect(invokeMock).not.toHaveBeenCalledWith('sessions:send', expect.anything());
  });

  it('does not offer the handoff without the desktop preload bridge', () => {
    const { getByRole, queryByRole } = mount();
    fireEvent.click(getByRole('button', { name: 'Composer options' }));
    expect(queryByRole('menuitem', { name: /Open Freefall/ })).toBeNull();
  });
});
