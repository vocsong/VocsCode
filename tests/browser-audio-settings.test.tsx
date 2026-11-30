/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { SettingsView, openSettings } from '../src/renderer/src/components/SettingsView';
import { startRecording } from '../src/renderer/src/dictation';
import { useStore } from '../src/renderer/src/store';
import type { AppSettings } from '../src/shared/types';

vi.hoisted(() => {
  // api and the settings catalog resolve their platform at import time.
  vi.stubGlobal('harness', { platform: 'browser', invoke: vi.fn(), on: vi.fn(() => () => undefined) });
});
vi.mock('../src/renderer/src/terminal/host', () => ({ createTerminal: vi.fn().mockResolvedValue(null) }));

afterEach(() => {
  cleanup();
  localStorage.removeItem('vocs.microphoneDeviceId');
});
afterAll(() => vi.unstubAllGlobals());

it('starts browser dictation without constraining capture to the saved desktop microphone', async () => {
  localStorage.setItem('vocs.microphoneDeviceId', 'desktop-usb-input');
  const stopTrack = vi.fn();
  const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] });
  const start = vi.fn();
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('MediaRecorder', class extends EventTarget {
    state = 'inactive';
    start() {
      start();
      this.state = 'recording';
      queueMicrotask(() => this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob(['audio']) })));
    }
    stop = vi.fn();
  });
  vi.stubGlobal('AudioContext', class {
    createAnalyser = () => ({ fftSize: 1024 });
    createMediaStreamSource = () => ({ connect: vi.fn() });
    close = vi.fn().mockResolvedValue(undefined);
  });

  const recording = await startRecording(new AbortController().signal);
  recording.cancel();
  expect(getUserMedia.mock.calls).toStrictEqual([[{ audio: {
    channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
  } }]]);
  expect(start).toHaveBeenCalledTimes(1);
  expect(stopTrack).toHaveBeenCalledTimes(1);
});

it('omits Sound from browser settings navigation and search and falls back to General without probing devices', async () => {
  const enumerateDevices = vi.fn().mockResolvedValue([]);
  const getUserMedia = vi.fn();
  vi.stubGlobal('navigator', { mediaDevices: Object.assign(new EventTarget(), { enumerateDevices, getUserMedia }) });
  useStore.setState({ view: 'settings', settings: {
    theme: 'system', defaultHarness: 'claude', notifications: true, providers: [], binaries: {},
  } as unknown as AppSettings });

  openSettings('sound');
  render(<SettingsView />);
  const sections = within(screen.getByRole('navigation', { name: 'Settings sections' }));
  expect(screen.getByRole('heading', { name: 'General', level: 1 })).toBeTruthy();
  expect(sections.queryByRole('button', { name: 'Sound' })).toBeNull();
  const mobileNav = screen.getByLabelText<HTMLSelectElement>('Settings section');
  expect(Array.from(mobileNav.options, (option) => option.value)).not.toContain('sound');

  fireEvent.click(sections.getByRole('button', { name: 'Appearance' }));
  expect(screen.getByRole('heading', { name: 'Appearance', level: 1 })).toBeTruthy();
  const search = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search settings' });
  for (const query of ['microphone input', 'notification sounds']) {
    fireEvent.change(search, { target: { value: query } });
    expect(screen.getByRole('heading', { name: 'No settings found' })).toBeTruthy();
  }

  await act(async () => openSettings('sound'));
  expect(search.value).toBe('');
  expect(screen.getByRole('heading', { name: 'General', level: 1 })).toBeTruthy();
  expect(sections.getByRole('button', { name: 'General' }).getAttribute('aria-current')).toBe('page');
  expect(enumerateDevices).not.toHaveBeenCalled();
  expect(getUserMedia).not.toHaveBeenCalled();
});
