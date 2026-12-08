/**
 * The composer's mic: click (or Ctrl+Shift+Space in the composer) to start, again to stop. The clip
 * goes to main, which transcribes it with the engine in Settings → Voice, and the transcript lands
 * at the caret — it is never sent on its own. Composer options switches between the cloud engine
 * and the local one, so a GPU busy with something else (a game) never has to be touched.
 */
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { DEFAULT_DICTATION, localModel } from '../../../shared/dictation';
import { invoke } from '../api';
import { MAX_DICTATION_SECONDS, bytesToBase64, startRecording, type Recording } from '../dictation';
import { useStore } from '../store';
import { Dropdown, Icon, MenuItem, Spinner } from './ui';
import { openSettings } from '../settings-nav';

export interface DictationHandle {
  toggle(): void;
  cancel(): void;
  /** Stop an active recording, transcribe it, and return the text without calling `onText`. */
  finishAndTranscribe(): Promise<string | null | undefined>;
}

export type DictationPhase = 'idle' | 'starting' | 'recording' | 'transcribing';

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export interface DictationButtonProps {
  onText: (text: string) => void;
  disabled?: boolean;
  compact?: boolean;
  showCancel?: boolean;
  testId?: string;
  onPhaseChange?: (phase: DictationPhase) => void;
  children?: React.ReactNode;
}

/**
 * Reusable microphone pill with Cloud/Local visual state, level ring and recording timer.
 * Shared by the composer (`DictationControl`) and structured harness question inputs (`ApprovalCard`).
 */
export const DictationButton = forwardRef<DictationHandle, DictationButtonProps>(function DictationButton(
  { onText, disabled = false, compact = false, showCancel = true, testId = 'dictation-mic', onPhaseChange, children },
  handle
) {
  const dictation = useStore((s) => s.settings?.dictation) ?? DEFAULT_DICTATION;
  const providerName = useStore((s) => s.settings?.providers?.find((p) => p.id === (s.settings?.dictation ?? DEFAULT_DICTATION).cloud.provider)?.name);
  const toast = useStore((s) => s.toast);
  const [phase, setPhase] = useState<DictationPhase>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const recording = useRef<Recording | null>(null);
  const startup = useRef<AbortController | null>(null);
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const phaseRef = useRef<DictationPhase>('idle');
  const onTextRef = useRef(onText);
  onTextRef.current = onText;
  const onPhaseChangeRef = useRef(onPhaseChange);
  onPhaseChangeRef.current = onPhaseChange;
  const setBoth = (next: DictationPhase) => {
    phaseRef.current = next;
    setPhase(next);
    onPhaseChangeRef.current?.(next);
  };

  const finish = async (deliver: boolean): Promise<string | null | undefined> => {
    const rec = recording.current;
    if (!rec || phaseRef.current !== 'recording') return undefined;
    recording.current = null;
    setBoth('transcribing');
    try {
      const wav = await rec.stop();
      if (!wav) {
        toast('Nothing was heard — check the microphone and speak a little longer.', 'info');
        return null;
      }
      const result = await invoke('dictation:transcribe', { audio: bytesToBase64(wav) });
      if (disabledRef.current) return null;
      if (result.text) {
        if (deliver) onTextRef.current(result.text);
        return result.text;
      }
      toast('No speech was recognized in that clip.', 'info');
      return null;
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
      return null;
    } finally {
      setBoth('idle');
    }
  };

  const begin = async () => {
    if (disabledRef.current) return;
    const controller = new AbortController();
    startup.current = controller;
    setBoth('starting');
    try {
      const rec = await startRecording(controller.signal);
      if (controller.signal.aborted || disabledRef.current) {
        rec.cancel();
        if (!controller.signal.aborted) setBoth('idle');
        return;
      }
      recording.current = rec;
      setElapsed(0);
      setLevel(0);
      setBoth('recording');
    } catch (e) {
      if (controller.signal.aborted) return;
      setBoth('idle');
      toast(e instanceof Error ? e.message : String(e), 'error');
    } finally {
      if (startup.current === controller) startup.current = null;
    }
  };

  const cancel = () => {
    startup.current?.abort();
    recording.current?.cancel();
    recording.current = null;
    if (phaseRef.current !== 'idle') setBoth('idle');
  };

  const toggle = () => {
    if (disabledRef.current) return;
    if (phaseRef.current === 'idle') void begin();
    else if (phaseRef.current === 'recording') void finish(true);
  };
  useImperativeHandle(handle, () => ({
    toggle,
    cancel,
    finishAndTranscribe: () => finish(false)
  }));

  // Locking the host field (e.g. submitting a question card) must never leave the microphone open.
  useEffect(() => {
    if (disabled && (startup.current || recording.current)) cancel();
  }, [disabled]);

  // The timer, the level meter and the length cap only run while the microphone is open.
  useEffect(() => {
    if (phase !== 'recording') return;
    const started = Date.now();
    const tick = setInterval(() => {
      const seconds = Math.floor((Date.now() - started) / 1000);
      setElapsed(seconds);
      if (seconds >= MAX_DICTATION_SECONDS) void finish(true);
    }, 250);
    let raf = 0;
    const meter = () => {
      setLevel(recording.current?.level() ?? 0);
      raf = requestAnimationFrame(meter);
    };
    raf = requestAnimationFrame(meter);
    return () => {
      clearInterval(tick);
      cancelAnimationFrame(raf);
    };
  }, [phase]);

  // Unmounting (switching sessions) must not leave the microphone open.
  useEffect(() => {
    return () => {
      startup.current?.abort();
      recording.current?.cancel();
      recording.current = null;
    };
  }, []);

  const local = dictation.engine === 'local';
  const cloudLabel = providerName ?? dictation.cloud.provider;
  const localLabel = localModel(dictation.local.model)?.label ?? dictation.local.model;
  const modeLabel = local ? 'Local' : 'Cloud';
  const starting = phase === 'starting';
  const startupLabel = 'Starting mic…';
  const micTitle =
    starting ? startupLabel : phase === 'recording'
      ? `Stop and transcribe (${modeLabel} · ${local ? localLabel : cloudLabel}) · Ctrl+Shift+Space`
      : phase === 'transcribing'
        ? `Transcribing with ${local ? `${localLabel} on this computer` : `${cloudLabel} (Cloud)`}…`
        : `Dictate with ${local ? `${localLabel} (Local)` : `${cloudLabel} (Cloud)`} · Ctrl+Shift+Space`;
  const micAriaLabel =
    starting ? startupLabel : phase === 'recording'
      ? `Stop dictation (${modeLabel})`
      : phase === 'transcribing'
        ? `Transcribing dictation (${modeLabel})`
        : `Start dictation (${modeLabel})`;
  const busy = phase === 'starting' || phase === 'transcribing';

  return (
    <div className={`dictation ${phase}${compact ? ' dictation-compact' : ''}`} data-engine={dictation.engine} style={{ '--dictation-level': level } as React.CSSProperties}>
      <button
        type="button"
        className={`icon-btn dictation-mic${phase === 'recording' ? ' is-recording' : ''}`}
        data-testid={testId}
        data-engine={dictation.engine}
        onClick={toggle}
        disabled={disabled || busy}
        aria-pressed={phase === 'recording'}
        title={micTitle}
        aria-label={micAriaLabel}
      >
        {phase === 'recording' && <span className="dictation-clock mono small" data-testid="dictation-clock" aria-hidden>{clock(elapsed)}</span>}
        <span className="dictation-mic-icon" aria-hidden>
          {busy ? <Spinner size={compact ? 12 : 14} /> : <Icon name="mic" size={compact ? 13 : 15} />}
          <span className="dictation-engine-badge">
            <Icon name={local ? 'cpu' : 'cloud'} size={compact ? 7 : 8} />
          </span>
        </span>
        {starting ? (
          <span className="dictation-startup-label">{startupLabel}</span>
        ) : (
          <span className="dictation-mode-label" data-testid="dictation-mode-label">{modeLabel}</span>
        )}
      </button>
      {showCancel && phase === 'recording' && (
        <button
          type="button"
          className="icon-btn dictation-cancel"
          data-testid="dictation-cancel"
          disabled={disabled}
          onClick={cancel}
          title="Discard recording"
          aria-label="Discard recording"
        >
          <Icon name="x" size={13} />
        </button>
      )}
      {children}
    </div>
  );
});

export const DictationControl = forwardRef<
  DictationHandle,
  {
    onText: (text: string) => void;
    onPhaseChange?: (phase: DictationPhase) => void;
    menuItems?: (close: () => void) => React.ReactNode;
    optionsLabel?: string;
    onOpenVoiceSettings?: () => void;
    disabled?: boolean;
  }
>(function DictationControl({ onText, onPhaseChange, menuItems, optionsLabel = 'Composer options', onOpenVoiceSettings, disabled = false }, handle) {
  const dictation = useStore((s) => s.settings?.dictation) ?? DEFAULT_DICTATION;
  const providerName = useStore((s) => s.settings?.providers?.find((p) => p.id === (s.settings?.dictation ?? DEFAULT_DICTATION).cloud.provider)?.name);
  const toast = useStore((s) => s.toast);
  const [phase, setPhase] = useState<DictationPhase>('idle');
  const buttonRef = useRef<DictationHandle>(null);

  const handlePhaseChange = (next: DictationPhase) => {
    setPhase(next);
    onPhaseChange?.(next);
  };

  useImperativeHandle(handle, () => ({
    toggle: () => buttonRef.current?.toggle(),
    cancel: () => buttonRef.current?.cancel(),
    finishAndTranscribe: () => buttonRef.current?.finishAndTranscribe() ?? Promise.resolve(undefined)
  }));

  const local = dictation.engine === 'local';
  const flipEngine = async () => {
    const engine = local ? 'cloud' : 'local';
    try {
      await invoke('settings:update', { dictation: { ...dictation, engine } });
      if (engine === 'cloud') return;
      const status = await invoke('dictation:status', undefined);
      const model = localModel(dictation.local.model);
      const missing = !status.supported ? status.detail : (status.build && !status.build.installed) || !status.models.includes(dictation.local.model) ? `${model?.label ?? 'The local'} model is not downloaded yet.` : undefined;
      if (missing) {
        toast(`${missing} Opening Settings → Voice.`, 'info');
        onOpenVoiceSettings?.();
        openSettings('voice');
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
    }
  };

  const cloudLabel = providerName ?? dictation.cloud.provider;
  const localLabel = localModel(dictation.local.model)?.label ?? dictation.local.model;
  const engineTitle = local
    ? `Dictating on this computer (whisper.cpp, ${localLabel}). Click to use ${providerName ?? 'the cloud provider'} instead.`
    : `Dictating with ${cloudLabel} (cloud). Click to run the model on this computer instead.`;

  return (
    <DictationButton ref={buttonRef} onText={onText} disabled={disabled} showCancel={false} onPhaseChange={handlePhaseChange}>
      <div className="dictation-options">
        <Dropdown
          align="right"
          width={300}
          trigger={() => (
            <button type="button" className="icon-btn" title={optionsLabel} aria-label={optionsLabel} disabled={disabled}>
              <Icon name="more" size={16} />
            </button>
          )}
        >
          {(close) => (
            <>
              <button
                type="button"
                role="menuitem"
                className="menu-item"
                data-testid="dictation-engine"
                data-engine={dictation.engine}
                onClick={() => { close(); void flipEngine(); }}
                disabled={phase !== 'idle'}
                title={engineTitle}
              >
                <span className="menu-item-label">
                  <Icon name={local ? 'cpu' : 'cloud'} size={14} />
                  Voice: {local ? 'Local' : 'Cloud'}
                </span>
              </button>
              {phase === 'recording' && (
                <MenuItem onClick={() => { close(); buttonRef.current?.cancel(); }}>
                  <Icon name="x" size={14} />
                  Discard recording
                </MenuItem>
              )}
              {menuItems?.(close)}
            </>
          )}
        </Dropdown>
      </div>
    </DictationButton>
  );
});
