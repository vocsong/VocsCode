/** Settings → General & Housekeep sections. */
import { useRef, useState } from 'react';
import { HARNESSES } from '../../../../shared/harness-meta';
import { DEFAULT_HOUSEKEEP_RECENT_DAYS, MAX_HOUSEKEEP_RECENT_DAYS, normalizeHousekeepRecentDays } from '../../../../shared/housekeep';
import { NOTIFICATION_SOUND_EVENTS, SOUND_CHOICES, resolveNotificationSounds, type NotificationSound, type NotificationSoundEvent } from '../../../../shared/notification-sounds';
import { DEFAULT_PALETTE, THEME_MODES, findPalette } from '../../../../shared/themes';
import type { AppSettings } from '../../../../shared/types';
import { UI_MODES } from '../../../../shared/ui-modes';
import { isWeb } from '../../api';
import { playNotificationSound } from '../../notification-sounds';
import { SETTINGS_PAGES, type SettingsSection } from '../../settings-catalog';
import { SettingsGroup } from '../SettingsPrimitives';
import { Button, Field, Icon, Toggle } from '../ui';

export function HousekeepSection({ recentDays, onSave }: { recentDays?: number; onSave: (days: number) => Promise<unknown> }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<{ days: number } | null>(null);
  const [invalid, setInvalid] = useState(false);
  const current = submitted?.days ?? normalizeHousekeepRecentDays(recentDays);
  const commit = (input: HTMLInputElement) => {
    if (draft === null) return;
    setDraft(null);
    // A blank or incomplete number is not an intentional zero. Only submit a valid, finished edit.
    setInvalid(!input.validity.valid);
    if (!input.validity.valid || input.valueAsNumber === current) return;
    const mine = { days: input.valueAsNumber };
    setSubmitted(mine);
    void onSave(mine.days).finally(() => setSubmitted((latest) => latest === mine ? null : latest));
  };

  return (
    <SettingsGroup id="housekeep-recent" title="Recent session protection" icon="clock">
      <Field label="Protect sessions used in the last (days)">
        <input
          type="number" min={0} max={MAX_HOUSEKEEP_RECENT_DAYS} step={1} required
          value={draft ?? current}
          aria-describedby="housekeep-recent-hint"
          onChange={(e) => { setDraft(e.currentTarget.value); setInvalid(false); }}
          onBlur={(e) => commit(e.currentTarget)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            commit(e.currentTarget);
          }}
        />
      </Field>
      <p id="housekeep-recent-hint" className="field-hint">Enter a whole number from 0 to {MAX_HOUSEKEEP_RECENT_DAYS} (default: {DEFAULT_HOUSEKEEP_RECENT_DAYS}). 0 disables only the age guard; other protections still apply.</p>
      {invalid && <p role="alert">That value wasn’t saved. Enter a whole number from 0 to {MAX_HOUSEKEEP_RECENT_DAYS}.</p>}
    </SettingsGroup>
  );
}

type UpdateSettings = (patch: Partial<AppSettings>) => Promise<AppSettings | void>;
type SoundSettings = NonNullable<AppSettings['notificationSounds']>;

function NotificationSoundControls({ settings, update }: { settings: AppSettings; update: UpdateSettings }) {
  const [saved, setSaved] = useState<SoundSettings>();
  const [pending, setPending] = useState(false);
  const saving = useRef(false);
  const previewRequest = useRef(0);
  const [previewError, setPreviewError] = useState('');
  const sounds = saved ?? resolveNotificationSounds(settings.notificationSounds);

  const save = async (next: SoundSettings) => {
    // The host replaces the whole object. Start the next edit from the confirmed response,
    // not from a potentially delayed settings push or a failed optimistic update.
    if (saving.current) return;
    saving.current = true;
    setPending(true);
    try {
      const result = await update({ notificationSounds: next });
      if (result?.notificationSounds) setSaved(result.notificationSounds);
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
    <Toggle checked={sounds.enabled} disabled={pending} onChange={(enabled) => void save({ ...sounds, enabled })} label="Notification sounds" />
    {(Object.keys(NOTIFICATION_SOUND_EVENTS) as NotificationSoundEvent[]).map((event) => {
      const label = NOTIFICATION_SOUND_EVENTS[event];
      const sound = sounds.events[event];
      return <div key={event} className="row gap8">
        <Field label={label} inline>
          <select value={sound} disabled={pending} onChange={(e) => {
            const selected = e.currentTarget.value as NotificationSound;
            void save({ ...sounds, events: { ...sounds.events, [event]: selected } });
          }}>
            {Object.entries(SOUND_CHOICES).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select>
        </Field>
        <Button size="sm" disabled={sound === 'off'} aria-label={`Preview sound for ${label}`} onClick={() => void preview(sound, label)}>Preview</Button>
      </div>;
    })}
    <div role="alert" className="field-hint">{previewError}</div>
  </div>;
}

export function GeneralSection({ settings, update, navigate }: { settings: AppSettings; update: UpdateSettings; navigate: (section: SettingsSection) => void }) {
  const palette = findPalette(settings.palette ?? DEFAULT_PALETTE);
  const mode = THEME_MODES.find((m) => m.id === settings.theme);
  const links: { section: SettingsSection; detail: string }[] = [
    { section: 'appearance', detail: `${UI_MODES.find((m) => m.id === (settings.uiMode ?? 'standard'))?.name ?? 'Standard'} · ${palette?.name ?? 'Default'} · ${mode?.name ?? 'System'}` },
    { section: 'sessions', detail: HARNESSES.find((h) => h.id === settings.defaultHarness)?.name ?? 'Choose your defaults' },
    { section: 'providers', detail: `${settings.providers.filter((p) => p.enabled).length} enabled providers` },
    { section: 'shortcuts', detail: 'Make it second nature' },
  ];
  return <div className="settings-section">
    <div className="settings-overview">
      <span className="settings-overview-symbol"><Icon name="settings" size={24} /></span>
      <div><div className="settings-eyebrow">YOUR WORKSPACE, YOUR WAY</div><h2>A little setup. A better flow.</h2><p>Start with the essentials, or search for exactly what you need.</p></div>
    </div>
    <div className="settings-quick-links">
      {links.map((link) => {
        const item = SETTINGS_PAGES.find((p) => p.id === link.section)!;
        return <button key={item.id} type="button" className="settings-quick-link" onClick={() => navigate(item.id)}>
          <span className="settings-quick-icon"><Icon name={item.icon} size={19} /></span><span><strong>{item.label}</strong><small>{link.detail}</small></span><Icon name="chevronRight" size={15} />
        </button>;
      })}
    </div>
    <SettingsGroup id="general-notifications" title="Stay in the loop" description="Get a heads-up when your agents need you, without interrupting your focus." icon="bell">
      <Toggle checked={settings.notifications} onChange={(v) => void update({ notifications: v })} label="Desktop notifications (banners only, while the window is unfocused)" />
      {!isWeb && <NotificationSoundControls settings={settings} update={update} />}
    </SettingsGroup>
    <SettingsGroup id="general-editor" title="Your editor" description="Jump from a file or diff into the editor you already love." icon="code">
      <Field label="Editor command" hint="Used by “Open in editor”. VS Code (code) supports jumping to a line.">
        <input value={settings.binaries.editor ?? ''} placeholder="code" onChange={(e) => update({ binaries: { ...settings.binaries, editor: e.target.value } })} />
      </Field>
    </SettingsGroup>
  </div>;
}
