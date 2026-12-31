/** The first message being drafted: its text, Shared skill pin, attachments, goal, completion and dictation. */
import { useEffect, useRef, useState } from 'react';
import type { FileAttachment, ImageAttachment, PiRuntime } from '../../../../shared/types';
import { cancelLiveSpan, insertTranscript, updateLiveSpan, type LiveDraftSpan } from '../../../../shared/dictation';
import type { HarnessCommand } from '../../../../shared/harness-commands';
import { SLASH_COMMANDS } from '../../../../shared/harness-meta';
import { parseSharedSkillCommand, sharedSkillSupported, type SharedSkillReceipt } from '../../../../shared/shared-skills';
import { canInvoke, invoke } from '../../api';
import { readAttachments } from '../../attachments';
import { useStore } from '../../store';
import { usePromptCompletion, usePromptSize } from '../composer/usePromptCompletion';
import type { DictationHandle, DictationPhase } from '../DictationControl';
import type { HarnessChoice } from './useHarnessChoice';

export const APP_COMMAND_NAMES = SLASH_COMMANDS.map(({ name }) => name);
const FIRST_PROMPT_COMMANDS = SLASH_COMMANDS.filter(({ name }) => name === 'skill');

export type FirstPromptDraft = ReturnType<typeof useFirstPrompt>;

export function useFirstPrompt({ harness, piRuntime, sdk, descriptor }: HarnessChoice, projectRoot: string) {
  const toast = useStore((s) => s.toast);
  const [prompt, setPrompt] = useState('');
  const [sharedPin, setSharedPin] = useState<SharedSkillReceipt>();
  const readingAttachments = useRef(0);
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [files, setFiles] = useState<FileAttachment[]>([]);
  const [goal, setGoal] = useState('');
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const dictationRef = useRef<DictationHandle>(null);
  const liveSpanRef = useRef<LiveDraftSpan | null>(null);
  const dictationPhaseRef = useRef<DictationPhase>('idle');
  const canDictate = canInvoke('dictation:transcribe');

  usePromptSize(promptRef, prompt, 220);

  const canStartShared = canInvoke('sharedSkills:startSession') && sharedSkillSupported(harness);
  const sharedBlocked = !!(images.length || files.length || goal.trim());
  const listShared = canStartShared && canInvoke('sharedSkills:list') && !sharedBlocked;
  const canSearchProject = !!projectRoot && canInvoke('fs:searchProject');
  const updatePrompt = (next: string) => {
    if (sharedPin && parseSharedSkillCommand(next)?.name !== sharedPin.name) setSharedPin(undefined);
    setPrompt(next);
  };
  const canListPi = harness === 'pi' && !!projectRoot && canInvoke('pi:firstPromptCommands');
  const [piCommands, setPiCommands] = useState<{ projectRoot: string; piRuntime: PiRuntime; entries: HarnessCommand[]; failed?: boolean }>();
  const piCommandsMatch = canListPi && piCommands?.projectRoot === projectRoot && piCommands.piRuntime === piRuntime;
  const localCommands = piCommandsMatch ? piCommands.entries : [];
  const completion = usePromptCompletion(promptRef, {
    text: prompt, setText: updatePrompt, app: FIRST_PROMPT_COMMANDS, harness: localCommands, harnessName: descriptor.name,
    harnessNote: localCommands.length
      ? 'User-installed Pi skills and templates. Project or extension commands may differ; you can still type them.'
      : piCommandsMatch && piCommands.failed
        ? 'Could not read local Pi commands. You can still type a native invocation.'
        : `No ${descriptor.name} commands to suggest before Start. You can still type a native invocation.`,
    showEmptySlashNote: true, listShared, offerShared: listShared,
    searchScope: canSearchProject ? { projectRoot } : undefined,
    onPickShared: ({ name, revision }) => {
      setSharedPin({ name, revision });
      setPrompt(`/skill ${name} `);
    }
  });

  const slashOpen = completion.slashOpen;
  useEffect(() => {
    setPiCommands(undefined);
    if (!slashOpen || !canListPi) return;
    let alive = true;
    void invoke('pi:firstPromptCommands', sdk ? { piRuntime: 'sdk' } : undefined).then((entries) => {
      if (alive) setPiCommands({ projectRoot, piRuntime, entries: entries.filter(({ name }) => !APP_COMMAND_NAMES.includes(name.toLowerCase())) });
    }).catch(() => {
      if (alive) setPiCommands({ projectRoot, piRuntime, entries: [], failed: true });
    });
    return () => { alive = false; };
  }, [slashOpen, canListPi, projectRoot, piRuntime, sdk]);

  /** A transcript lands at the caret (replacing a selection), and never submits the dialog on its own. */
  const insertDictation = (said: string) => {
    const el = promptRef.current;
    if (!el) return;
    const current = el.value;
    const { text: next, caret } = insertTranscript(current, el.selectionStart ?? current.length, el.selectionEnd ?? current.length, said);
    updatePrompt(next);
    completion.clear();
    requestAnimationFrame(() => {
      const box = promptRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(caret, caret);
    });
  };

  const applyLiveDictation = (said: string, final: boolean) => {
    const el = promptRef.current;
    if (!el) return;
    const current = el.value;
    const applied = updateLiveSpan(current, liveSpanRef.current, el.selectionStart ?? current.length, el.selectionEnd ?? current.length, said);
    liveSpanRef.current = final ? null : applied.span;
    updatePrompt(applied.text);
    completion.clear();
    requestAnimationFrame(() => {
      const box = promptRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(applied.caret, applied.caret);
    });
  };

  const cancelLiveDictation = (restore: boolean) => {
    const span = liveSpanRef.current;
    liveSpanRef.current = null;
    if (!restore) return;
    const el = promptRef.current;
    if (!el) return;
    const restored = cancelLiveSpan(el.value, span);
    if (!restored) return;
    updatePrompt(restored.text);
    requestAnimationFrame(() => {
      const box = promptRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(restored.caret, restored.caret);
    });
  };

  const addFiles = async (list: Iterable<File>) => {
    ++readingAttachments.current;
    try {
      const added = await readAttachments(list, (message) => toast(message, 'error'));
      setImages((prev) => [...prev, ...added.images]);
      setFiles((prev) => [...prev, ...added.files]);
    } finally { --readingAttachments.current; }
  };

  return {
    prompt, updatePrompt, sharedPin, canStartShared, sharedBlocked, listShared, canSearchProject, completion,
    images, setImages, files, setFiles, readingAttachments, addFiles, goal, setGoal, promptRef,
    canDictate, dictationRef, dictationPhaseRef, liveSpanRef, insertDictation, applyLiveDictation, cancelLiveDictation
  };
}
