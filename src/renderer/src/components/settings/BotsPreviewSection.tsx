import { canUseBots, updateBotsPreview, useBotsPreview } from '../../bots-preview';
import { SettingsGroup } from '../SettingsPrimitives';
import { Button, Toggle } from '../ui';

export function BotsPreviewSection() {
  const { status, busy } = useBotsPreview();
  if (!canUseBots()) return null;
  return <SettingsGroup title="Vocs Bots" icon="robot" description="Desktop preview for managing bot profiles and personal preferences. No live bot chat or jobs yet.">
    <Toggle label="Vocs Bots preview" checked={status?.enabled === true} disabled={!status || busy || !!status.error} onChange={(enabled) => void updateBotsPreview(enabled)} />
    {busy && <p role="status">Checking Vocs Bots preview…</p>}
    {status?.error && <p role="alert">{status.error.message}</p>}
    {(!status || status.error) && !busy && <Button onClick={() => void updateBotsPreview()}>Check preview status</Button>}
  </SettingsGroup>;
}
