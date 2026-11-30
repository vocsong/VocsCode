/** Keep the device ID in this desktop profile, never in shared AppSettings or IPC. */
const key = 'vocs.microphoneDeviceId';

export function loadMicrophoneDeviceId(): string {
  return localStorage.getItem(key) ?? '';
}

export function saveMicrophoneDeviceId(deviceId: string): void {
  if (deviceId) localStorage.setItem(key, deviceId);
  else localStorage.removeItem(key);
}
