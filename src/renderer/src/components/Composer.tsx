/** Prompt input: slash commands, @file mentions, and steer-vs-queue while a turn is running. */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { AcpAgentPreset, FileAttachment, ImageAttachment, ProviderConfig, SessionMeta } from '../../../shared/types';
import { contextWindowUsage } from '../../../shared/compaction';
import { HARNESS_BY_ID } from '../../../shared/harness-meta';
import { harnessRoutedText, type HarnessCommand } from '../../../shared/harness-commands';
import { harnessCommandNote, useHarnessCommandList } from '../harness-commands';
import { MAX_HOUSEKEEP_RECENT_DAYS } from '../../../shared/housekeep';
import { hasLiveWork } from '../../../shared/ongoing';
import { modelName } from '../../../shared/model-names';
import { cancelLiveSpan, insertTranscript, updateLiveSpan, type LiveDraftSpan } from '../../../shared/dictation';
import { isSharedSkillCommand, parseSharedSkillCommand } from '../../../shared/shared-skills';
import { parseWorktreeLeaseConflict } from '../../../shared/worktree-leases';
import { canInvoke, invoke, invokeErrorMessage } from '../api';
import { readAttachments } from '../attachments';
import { fmtSessionSpend } from '../format';
import { canHousekeepHere, openHousekeep } from '../housekeep';
import { openSettings } from '../settings-nav';
import { useSessionModels } from '../models';
import { useSessionBuilders } from '../live-builders';
import { NO_COMPOSER_HISTORY, useStore } from '../store';
import * as host from '../terminal/actions';
import { useUiMode } from '../ui-mode';
import { askConfirm, Button, Dropdown, Icon, MenuItem } from './ui';
import { DictationControl, type DictationHandle, type DictationPhase } from './DictationControl';
import { SessionControls, SessionMeter } from './SessionControls';
import { FastModeElectric } from './FastModeElectric';
import { canUseSharedSkills, sharedSkillSessionBlocker } from './SharedSkillsView';
import { ComposerAttachments, fileToAttachment } from './composer/ComposerAttachments';
import { usePromptCompletion, usePromptSize } from './composer/usePromptCompletion';
import { ComposerSendControls } from './composer/ComposerSendControls';
import { runComposerSlashCommand, SLASH_COMMANDS } from './composer/slash-commands';

export { fileToAttachment };

/** With one pane the composer is the only one; in a split, only the active pane's takes focus and inserts. */
function ownsComposerFocus(sessionId: string): boolean {
  const st = useStore.getState();
  return st.layout.panes.length === 1 || st.activeId === sessionId;
}

/** Where the pane hands files dropped anywhere on it; set only while a writable composer is mounted. */
export type AttachFilesRef = React.MutableRefObject<((files: File[]) => void) | null>;

const NO_HARNESS_COMMANDS: HarnessCommand[] = [];
const NO_PROVIDERS: ProviderConfig[] = [];
const NO_ACP_AGENTS: AcpAgentPreset[] = [];
// A pane can unmount and remount before the host acknowledges the send.
const pendingSharedSends = new Set<string>();

/** The idle prompt's hint, shorter in the minimalist Zen interface. */
const IDLE_PLACEHOLDER = {
  standard: 'Message the agent… @ files · / commands · ! shell',
  zen: 'Ask anything…'
} as const;

/** The app commands that mean something in a bot's conversation, which has no project, branch or terminal of its own. */
const BOT_CHAT_COMMANDS = SLASH_COMMANDS.filter(({ name }) => ['help', 'doctor', 'effort', 'usage', 'cost', 'compact', 'export', 'stop'].includes(name));

const ONGOING_PLACEHOLDER = {
  standard: 'Background work running… send a message anytime',
  zen: 'Background work running…'
} as const;

export function Composer({ session, attachRef }: { session: SessionMeta; attachRef?: AttachFilesRef }) {
  // Use the per-session draft directly: the Skills view can stage it, and a send may settle across a remount.
  const text = useStore((s) => s.drafts[session.id] ?? '');
  const setText = useCallback((next: string | ((draft: string) => string)) => {
    const st = useStore.getState();
    st.setDraft(session.id, typeof next === 'string' ? next : next(st.drafts[session.id] ?? ''));
  }, [session.id]);
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [files, setFiles] = useState<FileAttachment[]>([]);
  const readingAttachments = useRef(0);
  // History lives in the store, not here: App mounts the composer with `key={session.id}`, so a local
  // copy would be thrown away the moment the user switched sessions and came back.
  const history = useStore((s) => s.composerHistory[session.id] ?? NO_COMPOSER_HISTORY);
  const pushHistory = useStore((s) => s.pushComposerHistory);
  // The browse position stays local — it is a caret-like cursor, not part of the session's record.
  const [histIdx, setHistIdx] = useState(-1);
  const ref = useRef<HTMLTextAreaElement>(null);
  const dictation = useRef<DictationHandle>(null);
  const liveSpanRef = useRef<LiveDraftSpan | null>(null);
  const [dictationPhase, setDictationPhase] = useState<DictationPhase>('idle');
  const dictationPhaseRef = useRef<DictationPhase>('idle');
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const onDictationPhaseChange = (next: DictationPhase) => {
    dictationPhaseRef.current = next;
    setDictationPhase(next);
  };
  const fileInput = useRef<HTMLInputElement>(null);
  const toast = useStore((s) => s.toast);
  const providers = useStore((s) => s.settings?.providers) ?? NO_PROVIDERS;
  const acpAgents = useStore((s) => s.settings?.acpAgents) ?? NO_ACP_AGENTS;
  const [discardingHandoff, setDiscardingHandoff] = useState(false);
  const composerInsert = useStore((s) => s.composerInsert);
  const clearComposerInsert = useStore((s) => s.clearComposerInsert);
  const busy = session.status === 'running' || session.status === 'awaiting' || session.status === 'starting';
  /** `!cmd` runs locally in the terminal; the Run button replaces send/steer/queue while it is typed. */
  const shellDraft = text.trimStart().startsWith('!');
  const harness = HARNESS_BY_ID[session.config.harness];
  const botChat = session.bot?.role === 'chat';
  const acpPresetName = session.config.harness === 'acp' && session.config.acpAgent ? acpAgents.find((a) => a.id === session.config.acpAgent)?.name : undefined;
  const receivingHarness = acpPresetName ? `ACP (${acpPresetName})` : harness.name;
  const discardHandoff = async () => {
    setDiscardingHandoff(true);
    try {
      await invoke('sessions:discardHandoff', { id: session.id });
    } catch (e) {
      toast(invokeErrorMessage(e), 'error');
    } finally {
      if (mounted.current) setDiscardingHandoff(false);
    }
  };
  const caps = harness.capabilities;
  const archiving = useStore((s) => !!s.archiving[session.id]);
  const uiMode = useUiMode();
  // A live playbook builder is background work the lead will report on, like a harness task.
  const builders = useSessionBuilders(session.id);
  const { models } = useSessionModels(session);
  const currentModel = session.activeModel ?? session.config.model;
  const currentInfo = models.find((m) => currentModel && m.id === currentModel.model && m.provider === currentModel.provider);

  // Only warn when the catalog is explicit. An unknown capability (undefined) is not a claim.
  const visionWarning =
    currentModel && currentInfo?.supportsImages === false
      ? {
          model: modelName(currentModel.provider, currentModel.model),
          detail: caps.dropsUnsupportedImages
            ? `${harness.name} strips the attachment before it reaches the model, so an override here alone will not help — its own model catalog has to list image input too.`
            : 'The provider may reject the request or silently ignore the image.'
        }
      : null;

  const markVisionCapable = async () => {
    if (!currentModel) return;
    try {
      await invoke('models:setOverride', { provider: currentModel.provider, model: currentModel.model, supportsImages: true });
      toast(`${modelName(currentModel.provider, currentModel.model)} is now treated as vision-capable. Undo it under Settings → Providers.`, 'success');
    } catch (e) {
      toast(`Could not save the override: ${(e as Error).message}`, 'error');
    }
  };

  usePromptSize(ref, text, 320);

  useEffect(() => {
    const el = ref.current;
    // A pane opening beside the one being typed in must not steal the caret.
    if (!el || !ownsComposerFocus(session.id)) return;
    el.focus();
    // Put the caret at the end of a restored draft so typing continues where it left off.
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, [session.id]);

  // Text handed over from elsewhere (the terminal's "send to agent") lands below the current draft.
  useEffect(() => {
    // Inserts go to the active session; the composer of another pane leaves them for it.
    if (!composerInsert || !ownsComposerFocus(session.id)) return;
    const insert = composerInsert.text;
    setText((t) => (t.trim() ? `${t.replace(/\s+$/, '')}\n\n${insert}` : insert));
    clearComposerInsert();
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    });
  }, [composerInsert, clearComposerInsert, session.id, setText]);

  const reportedCommands = useHarnessCommandList(session);
  const harnessCommands = reportedCommands ?? NO_HARNESS_COMMANDS;
  const nativeGoal = session.nativeGoal?.toLowerCase() === 'goal' ? 'goal' : undefined;
  const canListShared = canUseSharedSkills('sharedSkills:list');
  const harnessNote = harnessCommandNote(harness, reportedCommands);
  const completion = usePromptCompletion(ref, {
    text, setText, app: botChat ? BOT_CHAT_COMMANDS : SLASH_COMMANDS, harness: harnessCommands, delegated: ['compact'], nativeGoal,
    harnessName: harness.name, harnessNote, searchScope: { sessionId: session.id },
    listShared: canListShared,
    offerShared: canListShared && canUseSharedSkills('sharedSkills:invoke') && !sharedSkillSessionBlocker(session, archiving),
    onPickShared: ({ name, revision }) => useStore.getState().setDraft(session.id, `/skill ${name} `, { name, revision })
  });

  /** Runs `!` draft in the session's shell: switch to the Terminal tab and type it in. Nothing reaches the harness. */
  const runShell = async (command: string) => {
    await host.runInTerminal(session.id, command);
  };

  const send = async (mode: 'now' | 'steer' | 'queue' = 'now') => {
    if (dictationPhaseRef.current === 'starting' || dictationPhaseRef.current === 'transcribing') return;
    let original = useStore.getState().drafts[session.id] ?? '';
    if (dictationPhaseRef.current === 'recording' && dictation.current) {
      const el = ref.current;
      const beforeDraft = el?.value ?? original;
      const selStart = el?.selectionStart ?? beforeDraft.length;
      const selEnd = el?.selectionEnd ?? beforeDraft.length;
      const said = await dictation.current.finishAndTranscribe();
      const activeSpan = liveSpanRef.current;
      liveSpanRef.current = null;
      if (!said) return;
      const latestEl = ref.current;
      const base = latestEl?.value ?? (useStore.getState().drafts[session.id] ?? '');
      const start = base === beforeDraft ? selStart : (latestEl?.selectionStart ?? base.length);
      const end = base === beforeDraft ? selEnd : (latestEl?.selectionEnd ?? base.length);
      original = activeSpan
        ? updateLiveSpan(base, activeSpan, start, end, said).text
        : insertTranscript(base, start, end, said).text;
      // If the user switched sessions while transcription was still finishing, keep the combined
      // transcript in this session's draft instead of silently sending in the background.
      if (!mounted.current) {
        useStore.getState().setDraft(session.id, original);
        return;
      }
    }
    const st = useStore.getState();
    const t = original.trim();
    if (!t && !images.length && !files.length) return;
    if (pendingSharedSends.has(session.id)) {
      toast('Wait for the shared skill send to finish.', 'info');
      return;
    }
    // Clears the draft and every popover/filter state derived from it. setText is programmatic here,
    // so onChange never fires — without this the stale mention/slash state keeps its key handling
    // alive and swallows ArrowUp/ArrowDown, breaking input history right after a send.
    const clearDraft = () => {
      setText('');
      completion.clear();
      setHistIdx(-1);
    };
    // Own this namespace before other app commands or ordinary sends. Don't turn leading whitespace
    // into a shared command by normalizing the draft, and never re-serialize its task arguments.
    if (isSharedSkillCommand(t)) {
      if (!isSharedSkillCommand(original)) {
        toast('Start /skill at the beginning of the draft, without leading spaces.', 'info');
        return;
      }
      if (images.length || files.length || readingAttachments.current) {
        toast('Shared skills cannot include attachments. Remove them before using /skill.', 'error');
        return;
      }
      if (t === '/skill') {
        if (!canUseSharedSkills('sharedSkills:list')) { toast('Shared skills are available in the desktop app.', 'info'); return; }
        clearDraft();
        st.setView('skills');
        return;
      }
      const command = parseSharedSkillCommand(original);
      if (!command) { toast('Usage: /skill <name> [task]', 'info'); return; }
      if (!canUseSharedSkills('sharedSkills:invoke')) { toast('Shared skills are available in the desktop app.', 'info'); return; }
      const latest = st.sessions.find((s) => s.id === session.id) ?? session;
      const blocker = sharedSkillSessionBlocker(latest, !!st.archiving[session.id]);
      if (blocker || mode !== 'now') { toast(blocker ?? 'Wait until the session is idle to use a shared skill.', 'info'); return; }
      pendingSharedSends.add(session.id);
      let edited = false;
      const pin = st.draftSharedSkills[session.id];
      const stopWatching = useStore.subscribe((next, previous) => {
        if (next.drafts[session.id] !== previous.drafts[session.id] || next.draftSharedSkills[session.id] !== previous.draftSharedSkills[session.id]) edited = true;
      });
      try {
        const result = await invoke('sharedSkills:invoke', { id: session.id, text: original, ...(pin?.name === command.name ? { revision: pin.revision } : {}) });
        if (result?.sent !== true) throw new Error('No send confirmation was returned.');
        pushHistory(session.id, original);
        if (!edited) clearDraft();
      } catch (e) {
        toast(`Could not confirm the shared skill was sent. Check the session before retrying. ${invokeErrorMessage(e)}`, 'error');
      } finally {
        stopWatching();
        pendingSharedSends.delete(session.id);
      }
      return;
    }
    const [command = '', ...args] = t.startsWith('/') ? t.slice(1).split(/\s+/) : [];
    // The popover matches /usage case-insensitively; make sure alternate casing stays local too.
    const typedCommand = command.toLowerCase() === 'usage' ? 'usage' : command;
    const appCommand = SLASH_COMMANDS.some((c) => c.name === typedCommand);
    if (botChat && (t.startsWith('!') || appCommand && !BOT_CHAT_COMMANDS.some((c) => c.name === typedCommand))) {
      toast(`${t.startsWith('!') ? 'Shell commands run' : `/${typedCommand} works`} in a session, not in a bot’s chat. Tell ${session.title} what you want instead.`, 'info');
      return;
    }
    if (typedCommand === 'housekeep') {
      if (images.length || files.length) { toast('Housekeep cannot include attachments.', 'error'); return; }
      const arg = t.slice('/housekeep'.length).trim().toLowerCase();
      const days = /^\d+$/.test(arg) ? Number(arg) : undefined;
      if (arg && arg !== 'sessions' && arg !== 'settings' && (days === undefined || days > MAX_HOUSEKEEP_RECENT_DAYS)) {
        toast(`Usage: /housekeep [days|sessions|settings]. Enter a whole number from 0 to ${MAX_HOUSEKEEP_RECENT_DAYS} for a one-time override.`, 'info');
        return;
      }
      if (!canHousekeepHere()) { toast('Housekeep is available in the desktop app.', 'info'); return; }
      clearDraft();
      if (arg === 'settings') openSettings('housekeep');
      else openHousekeep(days);
      return;
    }
    // `//name` is the explicit route to a harness command an app command shadows: one slash comes
    // off and the rest goes to the harness as an ordinary message (shared/harness-commands.ts).
    const routed = harnessRoutedText(t, SLASH_COMMANDS.map((c) => c.name));
    // A command the harness owns itself is prompt text, not an app command: `/goal` on a session whose
    // harness has its own goal goes to the harness verbatim (see shared/goal-driver.ts). The rest of
    // the send path is unchanged, so history and draft handling stay correct for free.
    if (nativeGoal && typedCommand === nativeGoal) {
      toast(`${harness.name} answers /${typedCommand} itself — sent to the harness.`, 'info');
      useStore.getState().setPanelTab('goal');
    } else if (appCommand) {
      if (files.length) { toast('App commands cannot include file attachments. Remove them or send a regular message.', 'error'); return; }
      // Known commands are cleared right away so long-running ones (/pr, /merge…) do not leave the
      // composer looking frozen; their progress and outcome appear as info lines in the transcript.
      clearDraft();
      void runComposerSlashCommand(typedCommand, args, {
        session,
        harness,
        currentInfo,
        providers,
        harnessCommands,
        harnessNote,
        nativeGoal,
        toast
      }).catch((e) => toast(String((e as Error).message ?? e), 'error'));
      return;
    }
    if (t.startsWith('!')) {
      if (files.length) { toast('Shell commands cannot include file attachments. Remove them first.', 'error'); return; }
      const command = t.slice(1).trim();
      pushHistory(session.id, t);
      clearDraft();
      if (command) await runShell(command);
      else toast('Type a command after ! — for example !git status', 'info');
      return;
    }
    const input = { text: routed ?? t, images: images.length ? images : undefined, files: files.length ? files : undefined, mode: busy ? mode : 'now' as const };
    pushHistory(session.id, t);
    clearDraft();
    setImages((current) => current.filter((image) => !images.includes(image)));
    setFiles((current) => current.filter((file) => !files.includes(file)));
    try {
      await invoke('sessions:send', { id: session.id, input });
    } catch (e) {
      const conflict = parseWorktreeLeaseConflict(e);
      if (conflict) {
        const ok = await askConfirm({
          title: 'Another session is writing here',
          body: (
            <>
              <strong>{conflict.holderTitle}</strong> is currently active in <code>{conflict.cwd}</code>. Running two writers in the same working directory can cause file and Git conflicts.
            </>
          ),
          confirmLabel: 'Run anyway',
          danger: true
        });
        if (ok) {
          try {
            await invoke('sessions:send', { id: session.id, input: { ...input, overrideWriterLease: true } });
            return;
          } catch (retryError) {
            toast(invokeErrorMessage(retryError), 'error');
          }
        }
      } else {
        toast(invokeErrorMessage(e), 'error');
      }
      // Keep a newer draft intact if the rejected send settled after the user began typing again.
      setText((current) => (current && original ? `${original}\n\n${current}` : original || current));
      setImages((current) => [...images, ...current]);
      setFiles((current) => [...files, ...current]);
    }
  };

  /** A transcript goes in at the caret (replacing a selection), and the caret ends up after it. */
  const insertDictation = (said: string) => {
    const el = ref.current;
    // The clip finished after the user switched sessions: it belongs to this session's draft.
    if (!el) {
      const draft = useStore.getState().drafts[session.id] ?? '';
      setText(insertTranscript(draft, draft.length, draft.length, said).text);
      return;
    }
    const current = el?.value ?? text;
    const { text: next, caret } = insertTranscript(current, el?.selectionStart ?? current.length, el?.selectionEnd ?? current.length, said);
    setText(next);
    setHistIdx(-1);
    requestAnimationFrame(() => {
      const box = ref.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(caret, caret);
    });
  };

  const applyLiveDictation = (said: string, final: boolean) => {
    const el = ref.current;
    if (!el) {
      const draft = useStore.getState().drafts[session.id] ?? '';
      const applied = updateLiveSpan(draft, liveSpanRef.current, draft.length, draft.length, said);
      liveSpanRef.current = final ? null : applied.span;
      setText(applied.text);
      return;
    }
    const current = el.value ?? text;
    const applied = updateLiveSpan(current, liveSpanRef.current, el.selectionStart ?? current.length, el.selectionEnd ?? current.length, said);
    liveSpanRef.current = final ? null : applied.span;
    setText(applied.text);
    setHistIdx(-1);
    requestAnimationFrame(() => {
      const box = ref.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(applied.caret, applied.caret);
    });
  };

  const cancelLiveDictation = (restore: boolean) => {
    const span = liveSpanRef.current;
    liveSpanRef.current = null;
    if (!restore) return;
    const el = ref.current;
    const current = el?.value ?? (useStore.getState().drafts[session.id] ?? '');
    const restored = cancelLiveSpan(current, span);
    if (!restored) return;
    setText(restored.text);
    requestAnimationFrame(() => {
      const box = ref.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(restored.caret, restored.caret);
    });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'Space') {
      e.preventDefault();
      dictation.current?.toggle();
      return;
    }
    if (e.key === 'Enter' && e.repeat && !e.shiftKey && isSharedSkillCommand(text)) {
      e.preventDefault();
      return;
    }
    if (completion.handleKey(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send(busy && caps.steer ? 'steer' : busy ? 'queue' : 'now');
      return;
    }
    if (e.key === 'Escape') {
      if (busy && !text) void invoke('sessions:interrupt', { id: session.id });
      return;
    }
    // Input history: ArrowUp walks back through earlier prompts, ArrowDown returns toward the draft.
    const browsing = histIdx >= 0 && text === history[histIdx];
    if (e.key === 'ArrowUp' && history.length && (!text || browsing)) {
      e.preventDefault();
      const i = Math.min(histIdx + 1, history.length - 1);
      setHistIdx(i);
      setText(history[i]);
      return;
    }
    if (e.key === 'ArrowDown' && browsing) {
      e.preventDefault();
      const i = histIdx - 1;
      setHistIdx(i);
      setText(i >= 0 ? history[i] : '');
    }
  };

  const addFiles = async (list: Iterable<File>) => {
    ++readingAttachments.current;
    try {
      const added = await readAttachments(list, (message) => toast(message, 'error'));
      setImages((prev) => [...prev, ...added.images]);
      setFiles((prev) => [...prev, ...added.files]);
    } finally { --readingAttachments.current; }
  };

  // A file dropped anywhere on the pane lands here, and the caret follows so typing can go on.
  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  useEffect(() => {
    if (!attachRef) return;
    attachRef.current = (dropped) => {
      void addFilesRef.current(dropped);
      ref.current?.focus();
    };
    return () => {
      attachRef.current = null;
    };
  }, [attachRef]);

  const onPaste = (e: React.ClipboardEvent) => {
    const pasted = [...(e.clipboardData?.files ?? [])];
    if (!pasted.length) return;
    e.preventDefault();
    void addFiles(pasted);
  };

  const ctx = contextWindowUsage(session.usage);
  const [launchingMacControl, setLaunchingMacControl] = useState(false);
  const macCompanion = window.vocsMacControl;
  const openMacCompanion = async () => {
    if (!macCompanion || launchingMacControl) return;
    setLaunchingMacControl(true);
    try {
      const result = await macCompanion.launch();
      if (!result.ok) toast(result.error, 'error');
      else toast('Freefall opened. Use Talk in its menu bar to control Mac apps.', 'info');
    } catch {
      toast('Could not open Freefall. Try opening it directly.', 'error');
    } finally {
      setLaunchingMacControl(false);
    }
  };
  const secondaryItems = (close: () => void) => <>
    {macCompanion && <MenuItem hint="Mac app control" disabled={launchingMacControl || dictationPhase !== 'idle'} onClick={() => { close(); void openMacCompanion(); }}>Open Freefall</MenuItem>}
    <MenuItem onClick={() => { close(); fileInput.current?.click(); }}>Attach files</MenuItem>
    <MenuItem hint={`${fmtSessionSpend(session.config.harness, session.usage.costUsd)}${ctx ? ` · ${ctx.percent}% context` : ''}`} onClick={() => { close(); useStore.getState().setPanelTab('usage'); }}>Session usage</MenuItem>
    {(session.queued ?? 0) > 0 && <div className="run-more-note" role="status">{session.queued} messages waiting for the current turn</div>}
  </>;

  return (
    <div className="composer">
      {completion.popovers}
      <ComposerAttachments
        images={images}
        files={files}
        visionWarning={visionWarning}
        onMarkVisionCapable={() => void markVisionCapable()}
        onRemoveImage={(i) => setImages((current) => current.filter((_, j) => j !== i))}
        onRemoveFile={(i) => setFiles((current) => current.filter((_, j) => j !== i))}
      />
      {session.pendingForkContext && (
        <div className="composer-handoff" role="status" data-testid="composer-handoff-banner">
          <Icon name="info" size={14} />
          <span>
            Next message to <strong>{receivingHarness}</strong> will include prior chat context (messages, plans, tool summaries and error excerpts).
          </span>
          <span className="spacer" />
          {canInvoke('sessions:discardHandoff') && (
            <Button
              size="sm"
              variant="ghost"
              disabled={discardingHandoff || busy || hasLiveWork(session, builders)}
              onClick={() => void discardHandoff()}
            >
              Continue without prior chat
            </Button>
          )}
        </div>
      )}
      <div className="composer-box">
        {session.config.fastMode && <FastModeElectric />}
        <textarea
          ref={ref}
          value={text}
          {...completion.textareaProps}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          placeholder={busy
            ? (caps.steer ? `Steer ${botChat ? session.title : 'the agent'}… (Enter sends now; send menu to queue)` : 'Queue a follow-up… (sent after this turn)')
            : botChat ? `Message ${session.title}…` : hasLiveWork(session, builders) ? ONGOING_PLACEHOLDER[uiMode] : IDLE_PLACEHOLDER[uiMode]}
          rows={1}
          spellCheck
        />
        <div className="composer-actions">
          <button type="button" className="icon-btn composer-attach" title="Attach files" aria-label="Attach files" onClick={() => fileInput.current?.click()}>
            <Icon name="plus" size={16} />
          </button>
          <input ref={fileInput} type="file" multiple hidden onChange={(e) => { if (e.target.files) void addFiles([...e.target.files]); e.target.value = ''; }} />
          <SessionControls session={session} />
          <span className="spacer" />
          {(session.queued ?? 0) > 0 && <span className="queued-hint" title="Messages waiting for the current turn">{session.queued}<span className="queued-label"> queued</span></span>}
          <SessionMeter session={session} />
          {canInvoke('dictation:transcribe') ? <DictationControl ref={dictation} onText={insertDictation} onLiveUpdate={applyLiveDictation} onLiveCancel={cancelLiveDictation} onPhaseChange={onDictationPhaseChange} menuItems={secondaryItems} /> : (
            <Dropdown align="right" width={260} trigger={() => <button type="button" className="icon-btn" title="Composer options" aria-label="Composer options"><Icon name="more" size={16} /></button>}>
              {secondaryItems}
            </Dropdown>
          )}
          <ComposerSendControls
            session={session}
            shellDraft={shellDraft}
            busy={busy}
            caps={caps}
            text={text}
            hasAttachments={images.length > 0 || files.length > 0}
            dictationPhase={dictationPhase}
            onSend={(mode) => void send(mode)}
          />
        </div>
      </div>
    </div>
  );
}
