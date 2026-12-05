import { useEffect, useRef, useState } from 'react';
import { resolveNotificationBanners } from '@shared/notification-banners';
import { NOTIFICATION_SOUND_EVENTS, SOUND_CHOICES, resolveNotificationSounds, type NotificationSound, type NotificationSoundEvent } from '../../../../shared/notification-sounds';
import type { AppSettings } from '../../../../shared/types';
import { microphoneError } from '../../dictation';
import { loadMicrophoneDeviceId, saveMicrophoneDeviceId } from '../../microphone-preference';
import { playNotificationSound } from '../../notification-sounds';
import { SettingsGroup } from '../SettingsPrimitives';
import { Button, Field, Toggle } from '../ui';

type UpdateSettings = (patch: Partial<AppSettings>) => Promise<AppSettings | void>;
type NotificationSettings = Pick<AppSettings, 'notificationSounds' | 'notificationBanners'>;

function NotificationControls({ settings, update }: { settings: AppSettings; update: UpdateSettings }) {
  const [saved, setSaved] = useState<NotificationSettings>();
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const previewRequest = useRef(0);
  const [previewError, setPreviewError] = useState('');
  const sounds = resolveNotificationSounds(saved?.notificationSounds ?? settings.notificationSounds);
  const banners = resolveNotificationBanners(saved?.notificationBanners ?? settings.notificationBanners);

  const save = async (patch: NotificationSettings) => {
    // The host replaces the whole object. Start the next edit from the confirmed response,
    // not from a potentially delayed settings push or a failed optimistic update.
    if (saving.current) return;
    saving.current = true;
    setPending(true);
    try {
      const result = await update(patch);
      if (result) setSaved({ notificationSounds: result.notificationSounds, notificationBanners: result.notificationBanners });
    } finally {
      saving.current = false;
      setPending(false);
    }
  };

  const preview = async (sound: NotificationSound, label: string) => {
    if (sound === 'off') return;
    const request = ++previewRequest.current;
    setPreviewError('');
    const started = await playNotificationSound(sound);
    if (request === previewRequest.current && !started) {
      setPreviewError(`Could not play the “${SOUND_CHOICES[sound]}” preview for ${label}.`);
    }
  };

  return <div>
    <div className="notification-toggles">
      <Toggle checked={sounds.enabled} disabled={pending} onChange={(enabled) => void save({ notificationSounds: { ...sounds, enabled } })} label="Notification sounds" />
      <Toggle checked={banners.enabled} disabled={pending} onChange={(enabled) => void save({ notificationBanners: { ...banners, enabled } })} label="In-app banners" />
    </div>
    {(Object.keys(NOTIFICATION_SOUND_EVENTS) as NotificationSoundEvent[]).map((event) => {
      const label = NOTIFICATION_SOUND_EVENTS[event];
      const sound = sounds.events[event];
      const selectId = `sound-tone-${event}`;
      return <div key={event} className="sound-tone-row">
        <label className="field-label" htmlFor={selectId}>{label}</label>
        <div className="sound-tone-controls">
          <select id={selectId} value={sound} disabled={pending} onChange={(e) => {
            const selected = e.currentTarget.value as NotificationSound;
            void save({ notificationSounds: { ...sounds, events: { ...sounds.events, [event]: selected } } });
          }}>
            {Object.entries(SOUND_CHOICES).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select>
          <Button size="sm" disabled={sound === 'off'} aria-label={`Preview sound for ${label}`} onClick={() => void preview(sound, label)}>Preview</Button>
        </div>
        <Toggle checked={banners.events[event]} disabled={pending || !banners.enabled} label="Banner" ariaLabel={`Show banner for ${label}`}
          onChange={(show) => void save({ notificationBanners: { ...banners, events: { ...banners.events, [event]: show } } })} />
      </div>;
    })}
    <div role="alert" className="field-hint">{previewError}</div>
  </div>;
}

function MicrophonePicker() {
  const [deviceId, setDeviceId] = useState(loadMicrophoneDeviceId);
  const [inputs, setInputs] = useState<MediaDeviceInfo[] | null>(null);
  const [listError, setListError] = useState('');
  const [actionError, setActionError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [requesting, setRequesting] = useState(false);

  useEffect(() => {
    const media = navigator.mediaDevices;
    if (!media?.enumerateDevices) return;
    let disposed = false;
    let request = 0;
    const enumerate = async () => {
      const mine = ++request;
      try {
        const devices = await media.enumerateDevices();
        if (disposed || mine !== request) return;
        setInputs(devices.filter((d) => d.kind === 'audioinput'));
        setListError('');
      } catch {
        if (disposed || mine !== request) return;
        setInputs(null);
        setListError('Could not list microphones. Reopen Sound settings to try again.');
      }
    };
    const onChange = () => void enumerate();
    media.addEventListener('devicechange', onChange);
    onChange();
    return () => {
      disposed = true;
      media.removeEventListener('devicechange', onChange);
    };
  }, [refresh]);

  const physicalInputs = inputs?.filter((d) => d.deviceId !== 'default' && d.deviceId !== 'communications');
  const choices = physicalInputs?.filter((d) => d.deviceId) ?? [];
  const missing = !!deviceId && !choices.some((d) => d.deviceId === deviceId);
  const hidden = physicalInputs?.some((d) => !d.deviceId || !d.label);
  const reveal = async () => {
    setRequesting(true);
    setActionError('');
    try {
      // This explicit action uses the existing OS/app permission gates and records nothing.
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const track of stream.getTracks()) track.stop();
      setRefresh((n) => n + 1);
    } catch (error) {
      setActionError(microphoneError(error).message);
    } finally {
      setRequesting(false);
    }
  };

  return <>
    <Field label="Microphone input">
      <select value={deviceId} onChange={(e) => {
        const next = e.currentTarget.value;
        try {
          saveMicrophoneDeviceId(next);
          setDeviceId(next);
          setActionError('');
        } catch {
          setActionError('Could not save the microphone choice. Your previous choice is still in use.');
        }
      }}>
        <option value="">System default</option>
        {missing && <option value={deviceId} disabled>{inputs ? 'Saved microphone (unavailable)' : 'Saved microphone'}</option>}
        {choices.map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `Microphone ${i + 1}`}</option>)}
      </select>
    </Field>
    {missing && inputs && <p role="status" className="field-hint">The saved microphone is not listed. Reconnect it or choose System default.</p>}
    {hidden && <>
      <p className="field-hint">Some microphones are hidden until access is granted. Detect microphones briefly opens the system microphone without recording.</p>
      <Button size="sm" disabled={requesting} onClick={() => void reveal()}>Detect microphones</Button>
    </>}
    {inputs?.length === 0 && <p className="field-hint">No microphones are listed. Connect a microphone and check your system permissions.</p>}
    {(actionError || listError) && <p role="alert" className="field-hint">{actionError || listError}</p>}
  </>;
}

export function SoundSection({ settings, update }: { settings: AppSettings; update: UpdateSettings }) {
  return <div className="settings-section">
    <SettingsGroup id="sound-microphone" title="Microphone" icon="mic" description="Used for recordings across Vocs Code on this desktop. Changes apply to the next recording.">
      <MicrophonePicker />
    </SettingsGroup>
    <SettingsGroup id="sound-notifications" title="Notifications" icon="bell" description="Choose a tone and an in-app banner for each event. Desktop banners are controlled separately in General.">
      <NotificationControls settings={settings} update={update} />
    </SettingsGroup>
  </div>;
}
