/** The New Session dialog's state: what the folder's defaults open it on, and starting the session. */
import { useEffect, useRef, useState } from 'react';
import type { AppSettings, SessionConfig } from '../../../../shared/types';
import { projectOf } from '../../../../shared/bots';
import { insertTranscript, updateLiveSpan } from '../../../../shared/dictation';
import { harnessRoutedText } from '../../../../shared/harness-commands';
import { resolveNewSessionDefaults, withFolderSessionDefaults } from '../../../../shared/session-defaults';
import { isSharedSkillCommand, parseSharedSkillCommand } from '../../../../shared/shared-skills';
import { invoke } from '../../api';
import { rememberEffort, rememberWithoutEffort } from '../../sessionActions';
import { useStore } from '../../store';
import { APP_COMMAND_NAMES, useFirstPrompt } from './useFirstPrompt';
import { useHarnessChoice } from './useHarnessChoice';
import { useWorkspaceBranch } from './useWorkspaceBranch';

const close = () => useStore.getState().openNewSession(false);

export function useNewSession() {
  const settings = useStore((s) => s.settings)!;
  const setActive = useStore((s) => s.setActive);
  const toast = useStore((s) => s.toast);
  const activeRoot = useStore((s) => projectOf(s.sessions.find((x) => x.id === s.activeId)));

  // The folder is chosen before the dialog opens (sidebar button or per-folder +) and can be switched
  // from the header. What the dialog shows is the folder's own remembered choices, falling back field
  // by field to the app-wide defaults (see session-defaults).
  const projectRoot = useStore((s) => s.newSessionRoot) ?? activeRoot ?? '';
  const initial = resolveNewSessionDefaults(settings, projectRoot);
  const [title, setTitle] = useState('');
  const [appendSystemPrompt, setAppendSystemPrompt] = useState('');
  const [maxBudget, setMaxBudget] = useState('');
  const [creating, setCreating] = useState(false);

  const choice = useHarnessChoice(settings, projectRoot, initial);
  const draft = useFirstPrompt(choice, projectRoot);
  const workspace = useWorkspaceBranch({ settings, projectRoot, initial, title, prompt: draft.prompt, modelRef: choice.modelRef });

  // Switching folders re-applies that folder's remembered choices; the drafted prompt, goal, title
  // and branch name stay, since they describe the work rather than the folder.
  const appliedRoot = useRef(projectRoot);
  useEffect(() => {
    if (appliedRoot.current === projectRoot) return;
    appliedRoot.current = projectRoot;
    const next = resolveNewSessionDefaults(useStore.getState().settings ?? settings, projectRoot);
    choice.applyDefaults(next);
    workspace.applyDefaults(next);
  }, [projectRoot]);

  const { needsChoice, harness, piRuntime, sdk, acpAgent, model, modelsLoading, noEffort, selectedEffort, fastSupport, fastMode, mode } = choice;
  const { folderIsRepo, useWorktree, isolate, branchPrefix, prefixOptions, branchName, autoSlug, folderBranches, base } = workspace;
  const {
    prompt, updatePrompt, sharedPin, canStartShared, sharedBlocked, completion, images, files, readingAttachments, goal,
    promptRef, dictationRef, dictationPhaseRef, liveSpanRef
  } = draft;
  const ready = !needsChoice && !!projectRoot && !modelsLoading && folderIsRepo !== undefined && (!isolate || !!branchPrefix);

  const create = async () => {
    if (needsChoice || creating || modelsLoading) return;
    if (dictationPhaseRef.current === 'starting' || dictationPhaseRef.current === 'transcribing') return;
    if (!projectRoot) {
      toast('Choose a project folder first.', 'error');
      return;
    }
    let effectivePrompt = prompt;
    if (dictationPhaseRef.current === 'recording' && dictationRef.current) {
      const el = promptRef.current;
      const beforeDraft = el?.value ?? prompt;
      const selStart = el?.selectionStart ?? beforeDraft.length;
      const selEnd = el?.selectionEnd ?? beforeDraft.length;
      const said = await dictationRef.current.finishAndTranscribe();
      const activeSpan = liveSpanRef.current;
      liveSpanRef.current = null;
      if (said) {
        const latestEl = promptRef.current;
        const base = latestEl?.value ?? beforeDraft;
        const start = base === beforeDraft ? selStart : (latestEl?.selectionStart ?? base.length);
        const end = base === beforeDraft ? selEnd : (latestEl?.selectionEnd ?? base.length);
        effectivePrompt = activeSpan
          ? updateLiveSpan(base, activeSpan, start, end, said).text
          : insertTranscript(base, start, end, said).text;
        updatePrompt(effectivePrompt);
      } else if (!beforeDraft.trim()) {
        return;
      }
    }
    const effectivePromptText = effectivePrompt.trim();
    const shared = isSharedSkillCommand(effectivePromptText);
    const skill = shared ? parseSharedSkillCommand(effectivePrompt) : null;
    const routed = harnessRoutedText(effectivePromptText, APP_COMMAND_NAMES);
    const command = /^\/([^\s/]+)/.exec(effectivePromptText)?.[1];
    if (shared) {
      if (!skill) { toast('Use /skill <name> [task] at the beginning of the prompt.', 'info'); return; }
      if (!canStartShared) { toast('Shared skills are unavailable for this harness or connection.', 'info'); return; }
      if (sharedBlocked || readingAttachments.current > 0) { toast('A Shared skill first prompt cannot include attachments or a Goal.', 'error'); return; }
    } else if (command && APP_COMMAND_NAMES.includes(command.toLowerCase())) {
      toast(`Vocs Code’s /${command} runs in Composer after the session starts. Use //${command} to address the harness instead.`, 'info');
      return;
    }
    setCreating(true);
    completion.clear();
    try {
      const config: SessionConfig = {
        harness,
        ...(harness === 'pi' ? { piRuntime } : {}),
        projectRoot,
        model,
        // undefined inherits the app preference in the main process; null explicitly omits it.
        effort: noEffort ? null : selectedEffort || undefined,
        fastMode: fastSupport.supported && fastMode,
        permissionMode: mode,
        useWorktree: isolate,
        branchPrefix: isolate ? branchPrefix : undefined,
        acpAgent: harness === 'acp' ? acpAgent : undefined,
        appendSystemPrompt: appendSystemPrompt.trim() || undefined,
        maxBudgetUsd: maxBudget ? Number(maxBudget) : undefined
      };
      // Persist before creation so an initial prompt also sees an explicit switch back to the
      // harness default instead of inheriting the previously remembered effort. The folder's own
      // record is what the next dialog on this project opens on; the app-wide values are kept as
      // they were (effort is shared with live session switches, model with cross-harness forks).
      // A model that takes no effort leaves both remembered efforts as they were.
      // A typed prefix joins the saved list (newest first, so a full list drops its oldest entry).
      const newPrefix = isolate && branchPrefix && !prefixOptions.includes(branchPrefix) ? branchPrefix : undefined;
      const remembered: Partial<AppSettings> = {
        ...(newPrefix ? { customBranchPrefixes: [newPrefix, ...(settings.customBranchPrefixes ?? [])] } : {}),
        defaultHarness: harness,
        defaultPermissionMode: mode,
        ...(sdk ? {} : { defaultModelByHarness: { ...settings.defaultModelByHarness, [harness]: model } }),
        folderSessionDefaults: withFolderSessionDefaults(settings, projectRoot, {
          harness,
          ...(sdk ? {} : { modelByHarness: { ...(settings.folderSessionDefaults?.[projectRoot]?.modelByHarness ?? {}), [harness]: model } }),
          ...(noEffort ? {} : { effort: selectedEffort || undefined }),
          permissionMode: mode,
          useWorktree,
          // The picker is only shown while isolating; a session without a worktree keeps the folder's prefix.
          ...(isolate && branchPrefix ? { branchPrefix } : {}),
          // Only an ACP session records an agent; another harness must not erase the folder's pick.
          ...(harness === 'acp' ? { acpAgent } : {})
        })
      };
      await (noEffort ? rememberWithoutEffort(remembered) : rememberEffort(selectedEffort || undefined, remembered));
      const request = {
        config,
        title: title.trim() || undefined,
        // The name is sent as previewed, so the branch is the one the dialog showed; the
        // checked-out branch is where an unspecified worktree starts anyway.
        ...(isolate && (branchName.trim() || autoSlug) ? { worktreeName: branchName.trim() || autoSlug } : {}),
        ...(isolate && base && base !== folderBranches.current ? { worktreeBase: base } : {})
      };
      const meta = skill
        ? await invoke('sharedSkills:startSession', { ...request, initialPrompt: effectivePrompt, revision: sharedPin?.name === skill.name ? sharedPin.revision : undefined })
        : await invoke('sessions:create', {
            ...request,
            initialPrompt: (routed ?? effectivePromptText) || undefined,
            initialImages: images.length ? images : undefined,
            initialFiles: files.length ? files : undefined,
            goal: harness === 'antigravity' ? undefined : goal.trim() || undefined
          });
      close();
      await setActive(meta.id);
    } catch (e) {
      toast(String((e as Error).message ?? e), 'error');
    } finally {
      setCreating(false);
    }
  };

  return {
    projectRoot, choice, draft, workspace, close, create, creating, ready,
    title, setTitle, appendSystemPrompt, setAppendSystemPrompt, maxBudget, setMaxBudget
  };
}
