/**
 * Settings → Voice: which engine the composer's mic uses, the cloud provider and model, and the
 * local whisper.cpp model with its download and server state.
 */
import { useEffect, useState } from 'react';
import { DEFAULT_DICTATION, DICTATION_IDLE_MINUTES, LOCAL_MODELS, cloudSttFor, localModel, type DictationCompute, type DictationLocalStatus, type DictationSettings } from '../../../shared/dictation';
import type { AppSettings } from '../../../shared/types';
import { invoke, on } from '../api';
import { useStore } from '../store';
import { Badge, Button, Field, Icon, Spinner, Toggle } from './ui';
import { openSettings } from '../settings-nav';
import { SettingsGroup } from './SettingsPrimitives';

/** ISO-639-1 codes offered as hints; the engines understand many more, which auto-detect still finds. */
const LANGUAGES: [string, string][] = [
  ['', 'Detect automatically'],
  ['en', 'English'],
  ['zh', 'Chinese'],
  ['ms', 'Malay'],
  ['ta', 'Tamil'],
  ['hi', 'Hindi'],
  ['id', 'Indonesian'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['vi', 'Vietnamese'],
  ['th', 'Thai'],
  ['es', 'Spanish'],
  ['fr', 'French'],
  ['de', 'German'],
  ['it', 'Italian'],
  ['pt', 'Portuguese'],
  ['ru', 'Russian'],
  ['ar', 'Arabic']
];

function mb(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

export function VoiceSection({ settings }: { settings: AppSettings }) {
  const d = settings.dictation ?? DEFAULT_DICTATION;
  const toast = useStore((s) => s.toast);
  const update = (patch: Partial<DictationSettings>) => void invoke('settings:update', { dictation: { ...d, ...patch } });
  const [status, setStatus] = useState<DictationLocalStatus | null>(null);
  const [cloudModels, setCloudModels] = useState<{ id: string; label: string }[]>([]);
  const [installing, setInstalling] = useState(false);

  // The chosen build depends on the compute setting, and the download list on the model.
  useEffect(() => {
    let live = true;
    void invoke('dictation:status', undefined)
      .then((s) => live && setStatus(s))
      .catch(() => undefined);
    const off = on('push:dictationStatus', (s) => setStatus(s));
    return () => {
      live = false;
      off();
    };
  }, [d.local.model, d.local.compute]);

  const sttProviders = settings.providers.filter((p) => cloudSttFor(p.kind));
  const provider = settings.providers.find((p) => p.id === d.cloud.provider);
  const kind = cloudSttFor(provider?.kind);
  useEffect(() => {
    let live = true;
    setCloudModels(kind?.models ?? []);
    if (!provider || !kind) return;
    void invoke('dictation:cloudModels', { provider: provider.id })
      .then((r) => live && setCloudModels(r.models ?? []))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [provider?.id]);

  const model = localModel(d.local.model);
  const modelReady = !!status?.models.includes(d.local.model);
  const buildReady = !status?.build || status.build.installed;
  const needs = (status?.build && !status.build.installed ? status.build.bytes : 0) + (model && !modelReady ? model.bytes : 0);
  const download = status?.download;

  const install = async () => {
    setInstalling(true);
    try {
      await invoke('dictation:install', undefined);
      toast('Local dictation is ready.', 'success');
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      setInstalling(false);
    }
  };

  const removeModel = async (id: (typeof LOCAL_MODELS)[number]['id']) => {
    try {
      setStatus(await invoke('dictation:removeModel', { model: id }));
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  const computeLabel = (c: DictationCompute): string => {
    if (c === 'cpu') return 'CPU';
    if (c === 'gpu') return status?.gpuBuild ? `GPU — ${status.gpuBuild.label}` : 'GPU';
    return status?.gpu ? `Automatic (GPU: ${status.gpu})` : 'Automatic (no supported GPU found, so CPU)';
  };

  const isCloud = d.engine === 'cloud';
  const cloudModelLabel = d.cloud.model || kind?.defaultModel || 'custom model';
  const cloudSummary = !provider
    ? `${d.cloud.provider} (missing)`
    : !provider.hasApiKey && provider.kind !== 'openai-compatible'
      ? `${provider.name} · No API key yet`
      : `${provider.name} · ${cloudModelLabel}`;
  const localSummary = status && !status.supported
    ? 'Not supported on this platform'
    : download
      ? `Downloading ${download.item}…`
      : status && modelReady && buildReady
        ? `${model?.label ?? d.local.model} · ${status.server === 'ready' ? `Running on ${status.runningCompute === 'gpu' ? 'GPU' : 'CPU'}` : status.server === 'starting' ? 'Starting…' : 'Ready'}`
        : status?.supported
          ? `${model?.label ?? d.local.model} · Download needed (${mb(needs)})`
          : (model?.label ?? d.local.model);

  return (
    <div className="settings-section" data-testid="voice-settings" data-engine={d.engine}>
      <h2>Voice</h2>
      <p className="muted">
        Use the mic or <kbd>Ctrl+Shift+Space</kbd> to dictate at the caret. Click again to stop; nothing is sent to the agent until you send it.
      </p>
      <SettingsGroup id="voice-engine" title="Dictation" icon="mic">
        {/* Not a <Field>: a <label> would make its text a click target for the first card. */}
        <div className="field">
          <span className="field-label">Transcription mode</span>
          <div className="voice-engine-picker" role="group" aria-label="Dictation engine">
            <button
              type="button"
              className={`voice-engine-card${isCloud ? ' active' : ''}`}
              data-testid="voice-engine-cloud"
              data-engine="cloud"
              aria-pressed={isCloud}
              onClick={() => update({ engine: 'cloud' })}
            >
              <span className="voice-engine-head">
                <span className="voice-engine-icon">
                  <Icon name="cloud" size={16} />
                </span>
                <strong>Cloud</strong>
                {isCloud && (
                  <Badge tone="blue">
                    <Icon name="check" size={11} /> Active
                  </Badge>
                )}
              </span>
              <span className="voice-engine-desc">Sends audio to your speech provider. No local GPU or downloads.</span>
              <span className="voice-engine-meta">{cloudSummary}</span>
            </button>
            <button
              type="button"
              className={`voice-engine-card${!isCloud ? ' active' : ''}`}
              data-testid="voice-engine-local"
              data-engine="local"
              aria-pressed={!isCloud}
              onClick={() => update({ engine: 'local' })}
            >
              <span className="voice-engine-head">
                <span className="voice-engine-icon">
                  <Icon name="cpu" size={16} />
                </span>
                <strong>Local</strong>
                {!isCloud && (
                  <Badge tone="green">
                    <Icon name="check" size={11} /> Active
                  </Badge>
                )}
              </span>
              <span className="voice-engine-desc">Runs whisper.cpp on this machine. Audio never leaves your computer.</span>
              <span className="voice-engine-meta">{localSummary}</span>
            </button>
          </div>
          <span className="field-hint">Only settings for the active mode are shown below. You can also switch from Composer options next to the mic — switching to Cloud stops the local server right away so its GPU memory is freed.</span>
        </div>
        <div className="field">
          <Toggle checked={d.live} onChange={(live) => update({ live })} label="Live transcription" />
          <span className="field-hint">
            {isCloud
              ? 'Streams phrases into the input as you speak. Sends requests at pauses and every few seconds, which uses more cloud calls than transcribing on stop.'
              : 'Streams words into the input as you speak using rolling local chunks. Works best on a GPU or Base/Small CPU models.'}
          </span>
        </div>
        <Field label="Language" hint="A hint for the engine. English-only local models always transcribe English.">
          <select value={d.language} onChange={(e) => update({ language: e.target.value })}>
            {LANGUAGES.map(([code, name]) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
        </Field>
      </SettingsGroup>

      {isCloud ? (
        <SettingsGroup
          id="voice-cloud"
          className="voice-mode-group voice-mode-cloud"
          title="Cloud transcription"
          icon="cloud"
          badge={<Badge tone="blue">Active</Badge>}
          description="Audio is sent to the selected provider or compatible speech server for transcription."
        >
          <Field label="Provider" hint="Uses the key stored for that provider under Providers & keys. A custom OpenAI-compatible provider can point at a speech server of your own, on this machine or elsewhere.">
            <select
              value={d.cloud.provider}
              onChange={(e) => {
                const next = settings.providers.find((p) => p.id === e.target.value);
                update({ cloud: { provider: e.target.value, model: cloudSttFor(next?.kind)?.defaultModel ?? '' } });
              }}
            >
              {!provider && <option value={d.cloud.provider}>{d.cloud.provider} (missing)</option>}
              {sttProviders.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.hasApiKey || p.kind === 'openai-compatible' ? '' : ' — no key yet'}
                </option>
              ))}
            </select>
          </Field>
          {provider && !provider.hasApiKey && provider.kind !== 'openai-compatible' && (
            <div className="info-line info-warn">
              <Icon name="alert" size={13} />
              <span>
                {provider.name} has no API key yet.{' '}
                <button type="button" className="link-btn" onClick={() => openSettings('providers')}>
                  Add one under Providers & keys
                </button>
                {provider.envKey ? ` (or set ${provider.envKey}).` : '.'}
              </span>
            </div>
          )}
          <Field label="Model" hint={kind?.defaultModel ? `Leave empty for ${kind.defaultModel}.` : 'The model id your server expects.'}>
            <input list="dictation-cloud-models" value={d.cloud.model} placeholder={kind?.defaultModel || 'model id'} onChange={(e) => update({ cloud: { ...d.cloud, model: e.target.value } })} />
            <datalist id="dictation-cloud-models">
              {cloudModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </datalist>
          </Field>
        </SettingsGroup>
      ) : (
        <SettingsGroup
          id="voice-local"
          className="voice-mode-group voice-mode-local"
          title="Local transcription"
          icon="cpu"
          badge={<Badge tone="green">Active</Badge>}
          description={
            <>
              Runs{' '}
              <button type="button" className="link-btn" onClick={() => void invoke('app:openExternal', { url: 'https://github.com/ggml-org/whisper.cpp' })}>
                whisper.cpp
              </button>{' '}
              locally: audio never leaves this machine. The build and model are pinned and checksum-verified. The server starts on your first clip and stops when idle.
            </>
          }
        >
          {status && !status.supported && (
            <div className="info-line info-warn">
              <Icon name="alert" size={13} />
              <span>{status.detail}</span>
            </div>
          )}
          <Field label="Model">
            <select value={d.local.model} onChange={(e) => update({ local: { ...d.local, model: e.target.value as DictationSettings['local']['model'] } })}>
              {LOCAL_MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} — {mb(m.bytes)} · {m.hint}
                  {status?.models.includes(m.id) ? ' · downloaded' : ''}
                </option>
              ))}
            </select>
          </Field>
          {(status?.gpuBuild || status?.systemServer) && (
            <Field label="Runs on" hint={status?.gpuBuild ? `The GPU build is a one-time ${mb(status.gpuBuild.bytes)} download (it carries the CUDA runtime); the small CPU build comes with it as a fallback.` : undefined}>
              <select value={d.local.compute} onChange={(e) => update({ local: { ...d.local, compute: e.target.value as DictationCompute } })}>
                {(['auto', 'gpu', 'cpu'] as const).map((c) => (
                  <option key={c} value={c}>
                    {computeLabel(c)}
                  </option>
                ))}
              </select>
            </Field>
          )}
          <Field label="Stop the server after" hint="Idle time before the local server exits and frees its memory. The next clip starts it again (a few seconds).">
            <select value={d.local.idleMinutes} onChange={(e) => update({ local: { ...d.local, idleMinutes: Number(e.target.value) } })}>
              {DICTATION_IDLE_MINUTES.map((m) => (
                <option key={m} value={m}>
                  {m === 60 ? '1 hour' : `${m} minute${m === 1 ? '' : 's'}`}
                </option>
              ))}
            </select>
          </Field>
          {status?.supported && (
            <div className="dictation-local" data-testid="dictation-local-status">
              {download ? (
                <div className="dictation-progress">
                  <span className="small">
                    Downloading {download.item}… {mb(download.received)} of {mb(download.total)}
                  </span>
                  <progress max={download.total} value={download.received} />
                  <Button size="sm" variant="ghost" onClick={() => void invoke('dictation:cancelInstall', undefined)}>
                    Cancel
                  </Button>
                </div>
              ) : modelReady && buildReady ? (
                <div className="row gap8">
                  <Badge tone="green">Ready</Badge>
                  {status.server === 'ready' ? (
                    <>
                      <span className="muted small">Server running on the {status.runningCompute === 'gpu' ? 'GPU' : 'CPU'}.</span>
                      <Button size="sm" variant="ghost" icon="stop" onClick={() => void invoke('dictation:stopLocal', undefined).then(setStatus)}>
                        Stop now
                      </Button>
                    </>
                  ) : status.server === 'starting' ? (
                    <span className="muted small">
                      <Spinner size={11} /> Starting…
                    </span>
                  ) : (
                    <span className="muted small">Server stopped; the next local clip starts it.</span>
                  )}
                </div>
              ) : (
                <div className="row gap8">
                  <Button size="sm" variant="primary" icon="download" disabled={installing} onClick={() => void install()}>
                    Download ({mb(needs)})
                  </Button>
                  <span className="muted small">{status.build && !status.build.installed ? `whisper.cpp ${status.build.label} + ${model?.label} model` : `${model?.label} model`}</span>
                </div>
              )}
              {status.error && (
                <div className="info-line info-error">
                  <Icon name="alert" size={13} />
                  <span>{status.error}</span>
                </div>
              )}
              {status.models.filter((id) => id !== d.local.model).length > 0 && (
                <div className="dictation-models">
                  <span className="muted small">Other downloaded models:</span>
                  {status.models
                    .filter((id) => id !== d.local.model)
                    .map((id) => (
                      <span key={id} className="dictation-model-chip">
                        {localModel(id)?.label ?? id}
                        <button type="button" className="icon-btn" title={`Delete the ${localModel(id)?.label ?? id} model`} aria-label={`Delete ${id}`} onClick={() => void removeModel(id)}>
                          <Icon name="trash" size={12} />
                        </button>
                      </span>
                    ))}
                </div>
              )}
            </div>
          )}
        </SettingsGroup>
      )}
    </div>
  );
}
