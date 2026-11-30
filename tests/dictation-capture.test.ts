/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startRecording } from '../src/renderer/src/dictation';

const audio = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };

function mockCapture(failure: string) {
  const getUserMedia = vi.fn().mockRejectedValue(new DOMException('', failure));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  return getUserMedia;
}

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('desktop dictation capture', () => {
  it('uses the system default when there is no device preference', async () => {
    const capture = mockCapture('NotFoundError');
    await expect(startRecording(new AbortController().signal)).rejects.toThrow('No microphone was found.');
    expect(capture.mock.calls).toEqual([[{ audio }]]);
  });

  it('requests the current preference exactly and never falls back when it is missing', async () => {
    const capture = mockCapture('OverconstrainedError');
    localStorage.setItem('vocs.microphoneDeviceId', 'usb-input');
    await expect(startRecording(new AbortController().signal)).rejects.toThrow('choose System default');
    expect(capture.mock.calls).toEqual([[{ audio: { ...audio, deviceId: { exact: 'usb-input' } } }]]);
    localStorage.removeItem('vocs.microphoneDeviceId');
    await expect(startRecording(new AbortController().signal)).rejects.toThrow('No microphone was found.');
    expect(capture.mock.calls).toEqual([[{ audio: { ...audio, deviceId: { exact: 'usb-input' } } }], [{ audio }]]);
  });
});
