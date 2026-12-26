/** New session dialog: project directory, harness, model, permission mode and worktree isolation (with its branch prefix). */
import React, { useEffect, useId, useRef, useState } from 'react';
import type { AppSettings, EffortLevel, FileAttachment, HarnessId, ImageAttachment, ModelInfo, ModelRef, PermissionMode, PiRuntime, SessionConfig } from '../../../shared/types';
import { projectOf } from '../../../shared/bots';
import { branchNameFromText, branchPrefixOptions, branchSlug, normalizeBranchPrefix } from '../../../shared/branch-prefix';
import { PERMISSION_MODE_LABELS, SLASH_COMMANDS, closestPermissionMode, effortOptionsFor, permissionModeHint } from '../../../shared/harness-meta';
import { FAST_MODE_COST_WARNING, fastModeSupport } from '../../../shared/fast-mode';
import { cancelLiveSpan, insertTranscript, updateLiveSpan, type LiveDraftSpan } from '../../../shared/dictation';
import { modelName as formatModelName } from '../../../shared/model-names';
import { rememberedModel, resolveNewSessionDefaults, withFolderSessionDefaults } from '../../../shared/session-defaults';
import { harnessRoutedText, type HarnessCommand } from '../../../shared/harness-commands';
import { isSharedSkillCommand, parseSharedSkillCommand, sharedSkillSupported, type SharedSkillReceipt } from '../../../shared/shared-skills';
import { canInvoke, invoke, modKey } from '../api';
import { extractDroppedFiles, isFileDrag, readAttachments } from '../attachments';
import { rememberEffort, rememberWithoutEffort } from '../sessionActions';
import { useStore } from '../store';
import { Badge, Button, Field, Icon, Kbd, MenuItem, Modal, Spinner, Toggle } from './ui';
import { AcpPresetSelect } from './AcpPresetSelect';
import { ComposerAttachments } from './composer/ComposerAttachments';
import { usePromptCompletion, usePromptSize } from './composer/usePromptCompletion';
import { DictationControl, type DictationHandle, type DictationPhase } from './DictationControl';
import { ModelPicker } from './ModelPicker';
import { FolderPicker } from './FolderPicker';
import { folderChoices } from '../folderChoices';
import { HARNESS_CARDS, HARNESS_GROUPS, harnessCardKey, harnessCardLabel, harnessCardSetupName, type HarnessCard } from '../harness-cards';
import { HARNESS_PATH_SETTING, harnessPinned, setupReadiness } from '../../../shared/setup-steps';
import { SetupChecklist, type PathSetting } from './setup/SetupChecklist';
import { openHarnessRow } from './setup/harness-row-request';

/** The prefix select's "Custom…" option; never a valid prefix itself (`:` cannot be in a ref). */
const CUSTOM_PREFIX = ':custom';
const APP_COMMAND_NAMES = SLASH_COMMANDS.map(({ name }) => name);
const FIRST_PROMPT_COMMANDS = SLASH_COMMANDS.filter(({ name }) => name === 'skill');

/** How long typing must pause before the first prompt is sent to the background model for a branch name. */
const NAME_SUGGEST_DELAY_MS = 700;

/** Maps harnesses with npm-distributed CLIs to their `harness:install` target id. */
const UPDATE_INSTALL_ID: Partial<Record<HarnessId, 'claude' | 'codex' | 'pi' | 'dsh'>> = {
  claude: 'claude',
  codex: 'codex',
  'codex-exec': 'codex',
  pi: 'pi',
  acp: 'dsh'
};


export function NewSessionDialog() {
  const settings = useStore((s) => s.settings)!;
  const availability = useStore((s) => s.availability);
  const harnessUpdates = useStore((s) => s.harnessUpdates);
  const checkHarnessUpdates = useStore((s) => s.checkHarnessUpdates);
  const availabilityError = useStore((s) => s.availabilityError);
  const refreshAvailability = useStore((s) => s.refreshAvailability);
  const [updatingCli, setUpdatingCli] = useState(false);
  const close = () => useStore.getState().openNewSession(false);
  const setActive = useStore((s) => s.setActive);
  const toast = useStore((s) => s.toast);
  const activeSession = useStore((s) => s.sessions.find((x) => x.id === s.activeId));

  // The folder is chosen before the dialog opens (sidebar button or per-folder +) and can be switched
  // from the header. What the dialog shows is the folder's own remembered choices, falling back field
  // by field to the app-wide defaults (see session-defaults).
  const projectRoot = useStore((s) => s.newSessionRoot) ?? projectOf(activeSession) ?? '';
  const sessions = useStore((s) => s.sessions);
  const initial = resolveNewSessionDefaults(settings, projectRoot);
  const [needsChoice, setNeedsChoice] = useState(initial.harness === 'native');
  const [harness, setHarness] = useState<HarnessId>(initial.harness === 'native' ? 'pi' : initial.harness);
  const [piRuntime, setPiRuntime] = useState<PiRuntime>('cli');
  const sdk = harness === 'pi' && piRuntime === 'sdk';
  const sdkPath = sdk ? settings.pi?.sdkPath?.trim() || undefined : undefined;
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelsLoading, setModelsLoading] = useState(!!projectRoot);
  const [modelsError, setModelsError] = useState<string | undefined>();
  const [modelRefresh, setModelRefresh] = useState(0);
  // Set by Recheck and consumed by the next discovery, so only that one bypasses main's cache.
  const forceModelRefresh = useRef(false);
  const onboardingOpen = useStore((s) => s.onboardingOpen);
  const previousSetupOpen = useRef(onboardingOpen);
  useEffect(() => {
    if (previousSetupOpen.current && !onboardingOpen) setModelRefresh((v) => v + 1);
    previousSetupOpen.current = onboardingOpen;
  }, [onboardingOpen]);
  const [model, setModel] = useState<ModelRef | undefined>(initial.model);
  // The branch-name suggestion fires after a typing pause; it asks with the model picked by then,
  // not the one (possibly still loading) when typing started.
  const modelRef = useRef(model);
  modelRef.current = model;
  const [effort, setEffort] = useState<EffortLevel | ''>(initial.effort);
  const [fastMode, setFastMode] = useState(false);
  const [mode, setMode] = useState<PermissionMode>(initial.permissionMode);
  const [useWorktree, setUseWorktree] = useState(initial.useWorktree);
  // Built-in prefixes, then the user's saved ones; "Custom…" types a new one, saved on start.
  const prefixOptions = branchPrefixOptions(settings.customBranchPrefixes);
  const [prefixChoice, setPrefixChoice] = useState(initial.branchPrefix);
  const [customPrefix, setCustomPrefix] = useState('');
  // Empty means "derive it from the title or first prompt", the way the main process names it.
  const [branchName, setBranchName] = useState('');
  // The folder's local branches; the new branch starts from `base` ('' is the repository's HEAD).
  const [folderBranches, setFolderBranches] = useState<{ current?: string; branches: string[] }>({ branches: [] });
  const [base, setBase] = useState('');
  // The background model's name for the prompt it was asked about; stale once the prompt changes.
  const [suggested, setSuggested] = useState<{ prompt: string; name: string } | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  // Undefined until the folder has been probed; worktree isolation is offered only for a repository.
  const [folderIsRepo, setFolderIsRepo] = useState<boolean | undefined>(undefined);
  const [acpAgent, setAcpAgent] = useState(initial.acpAgent ?? settings.acpAgents[0]?.id ?? 'dsh');
  const [prompt, setPrompt] = useState('');
  const [sharedPin, setSharedPin] = useState<SharedSkillReceipt>();
  const readingAttachments = useRef(0);
  const [images, setImages] = useState<ImageAttachment[]>([]);
  const [files, setFiles] = useState<FileAttachment[]>([]);
  const [goal, setGoal] = useState('');
  const [title, setTitle] = useState('');
  const [advanced, setAdvanced] = useState(false);
  const [appendSystemPrompt, setAppendSystemPrompt] = useState('');
  const [maxBudget, setMaxBudget] = useState('');
  const [creating, setCreating] = useState(false);
  const [fileOver, setFileOver] = useState(false);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dictationRef = useRef<DictationHandle>(null);
  const liveSpanRef = useRef<LiveDraftSpan | null>(null);
  const dictationPhaseRef = useRef<DictationPhase>('idle');
  const promptId = useId();
  const harnessCardsId = useId();
  const permissionsId = useId();
  const permissionsHintId = useId();
  const fastModeLabelId = useId();
  const canDictate = canInvoke('dictation:transcribe');

  usePromptSize(promptRef, prompt, 220);

  // Switching folders re-applies that folder's remembered choices; the drafted prompt, goal, title
  // and branch name stay, since they describe the work rather than the folder.
  const appliedRoot = useRef(projectRoot);
  useEffect(() => {
    if (appliedRoot.current === projectRoot) return;
    appliedRoot.current = projectRoot;
    const next = resolveNewSessionDefaults(useStore.getState().settings ?? settings, projectRoot);
    setNeedsChoice(next.harness === 'native');
    setHarness(next.harness === 'native' ? 'pi' : next.harness);
    setPiRuntime('cli');
    setEffort(next.effort);
    setMode(next.permissionMode);
    setUseWorktree(next.useWorktree);
    setPrefixChoice(next.branchPrefix);
    setCustomPrefix('');
    if (next.acpAgent) setAcpAgent(next.acpAgent);
    setFolderBranches({ branches: [] });
    setBase('');
  }, [projectRoot]);

  // Every folder the sidebar knows, once each and most recently worked in first, whichever layout the
  // sidebar is in; the current one is listed even before it has a session.
  const folderList = folderChoices(sessions, settings, projectRoot);
  const chooseRoot = (root: string) => useStore.setState({ newSessionRoot: root });
  const browseRoot = async () => {
    try {
      const r = await invoke('app:pickFolder', { defaultPath: projectRoot || undefined });
      if (r.path) chooseRoot(r.path);
    } catch (e) {
      toast(String((e as Error).message ?? e), 'error');
    }
  };

  // `git worktree add` needs a repository; without one the toggle would only produce a failed
  // session creation, so the folder is probed before the toggle is offered.
  useEffect(() => {
    if (!projectRoot) {
      setFolderIsRepo(undefined);
      return;
    }
    let cancelled = false;
    setFolderIsRepo(undefined);
    invoke('git:folderIsRepo', { projectRoot })
      // Settled means known either way; only an in-flight probe leaves it undefined.
      .then((r) => !cancelled && setFolderIsRepo(!!r.isRepo))
      .catch(() => !cancelled && setFolderIsRepo(false));
    return () => {
      cancelled = true;
    };
  }, [projectRoot]);

  useEffect(() => {
    if (folderIsRepo !== true) return;
    let cancelled = false;
    invoke('git:folderBranches', { projectRoot })
      .then((r) => {
        if (cancelled) return;
        setFolderBranches({ current: r?.current, branches: Array.isArray(r?.branches) ? r.branches : [] });
        setBase(r?.current ?? '');
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [folderIsRepo, projectRoot]);

  // A picked prefix is the folder's from that moment, whether or not this dialog starts a session.
  // A typed one is saved when its session starts, so a half-typed prefix never lands in settings.
  const choosePrefix = (value: string) => {
    setPrefixChoice(value);
    const current = useStore.getState().settings;
    if (value === CUSTOM_PREFIX || !projectRoot || !current) return;
    void invoke('settings:update', { folderSessionDefaults: withFolderSessionDefaults(current, projectRoot, { branchPrefix: value }) }).catch(() => undefined);
  };

  const selectedCard = HARNESS_CARDS.find(({ descriptor, runtime }) => descriptor.id === harness && (runtime === undefined || runtime === piRuntime))!;
  const { descriptor } = selectedCard;
  const modes = descriptor.capabilities.permissionModes;
  const modelsAfterStart = descriptor.capabilities.modelSource === 'acp-config';

  useEffect(() => {
    if (!modes.includes(mode)) setMode(closestPermissionMode(harness, mode));
  }, [harness]);

  useEffect(() => {
    let cancelled = false;
    setModels([]);
    setModelsError(undefined);
    if (needsChoice) { setModel(undefined); setModelsLoading(false); return; }
    setModelsLoading(!!projectRoot);
    const remembered = rememberedModel(settings, projectRoot, harness);
    setModel(sdk ? undefined : remembered);
    if (!projectRoot) return;
    // Publish the same discovery to existing sessions; opening this dialog must not leave their
    // composer pickers on an older, private snapshot.
    // The SDK probes live; CLI and other caches are bypassed only for an explicit recheck.
    const refresh = forceModelRefresh.current;
    forceModelRefresh.current = false;
    useStore.getState().refreshModelCatalog(harness, { acpAgent, projectRoot, ...(sdk ? { piRuntime: 'sdk' } : {}), ...(refresh ? { refresh } : {}) })
      .then((r) => {
        if (cancelled) return;
        setModels(r.models);
        setModelsError(r.error);
        if (sdk || !remembered) {
          const def = r.models.find((m) => sdk && m.id === remembered?.model && m.provider === remembered.provider) ?? r.models.find((m) => m.isDefault) ?? r.models[0];
          if (def) setModel({ provider: def.provider, model: def.id });
        }
      })
      .catch((e) => !cancelled && setModelsError(String(e)))
      .finally(() => !cancelled && setModelsLoading(false));
    return () => {
      cancelled = true;
    };
  }, [harness, needsChoice, acpAgent, projectRoot, modelRefresh, sdk, sdkPath]);

  const catalogs = useStore((s) => s.modelCatalog);
  const selectedKey = harnessCardKey(selectedCard);
  const selectedCatalog = needsChoice ? undefined : catalogs[selectedKey as keyof typeof catalogs];
  // Reflect background stale-while-revalidate refreshes into the open dialog without clobbering
  // an explicit loading state.
  useEffect(() => {
    if (!projectRoot || modelsLoading || !selectedCatalog || selectedCatalog.loading || !selectedCatalog.models.length) return;
    setModels(selectedCatalog.models);
    if (!selectedCatalog.error) setModelsError(undefined);
  }, [projectRoot, modelsLoading, selectedCatalog]);

  const acpCommand = settings.acpAgents.find((a) => a.id === acpAgent)?.command;
  const readinessFor = (card: HarnessCard, catalog: { loading: boolean; count: number; error?: string } | undefined) => setupReadiness({
    harness: card.descriptor.id, name: harnessCardSetupName(card), sdk: card.runtime === 'sdk', availability: availability[card.descriptor.id], catalog,
    pinned: card.runtime !== 'sdk' && harnessPinned(settings, card.descriptor.id), acpCommand
  });
  const cardReadiness = (card: HarnessCard) => {
    const cached = catalogs[harnessCardKey(card) as keyof typeof catalogs];
    return readinessFor(card, cached && { loading: cached.loading, count: cached.models.length, error: cached.error });
  };
  const selectedReadiness = readinessFor(selectedCard, projectRoot ? { loading: modelsLoading, count: models.length, error: modelsError } : undefined);
  // The checklist replaces the picker only when a session can't start: nothing installed, or no
  // models at all. Anything else that needs attention (signed out with an API route still listing
  // models, an unconfirmed sign-in, saved suggestions) keeps the picker under a one-step notice.
  const setupStep = needsChoice ? undefined : selectedReadiness.next;
  // Listed models can belong to another route (an API provider for a signed-out Claude), so any
  // listed model keeps the picker; the notice above it carries the sign-in step.
  const needsSetup = !!setupStep && (setupStep.id === 'install' || (!modelsLoading && models.length === 0));
  const setupNotice = !!setupStep && !needsSetup && !modelsLoading;
  const pathTool = HARNESS_PATH_SETTING[harness];
  const saveSettings = async (patch: Partial<AppSettings>) => {
    useStore.setState({ settings: await invoke('settings:update', patch) });
    await refreshAvailability();
  };
  const setupPath: PathSetting | undefined = sdk
    ? { label: 'Pi SDK path', value: settings.pi?.sdkPath ?? '', save: (value) => saveSettings({ pi: { ...settings.pi, sdkPath: value } }) }
    : pathTool && { label: `${harnessCardSetupName(selectedCard)} path`, value: settings.binaries?.[pathTool] ?? '', save: (value) => saveSettings({ binaries: { ...settings.binaries, [pathTool]: value } }) };
  const setupProps = {
    name: harnessCardSetupName(selectedCard),
    readiness: selectedReadiness,
    path: setupPath,
    onSettled: () => { forceModelRefresh.current = true; setModelRefresh((v) => v + 1); },
    onOpenSettings: () => { close(); openHarnessRow(selectedKey); },
    onGuide: () => useStore.getState().openOnboarding(harness),
  };
  const selectedModel = models.find((m) => model && m.id === model.model && m.provider === model.provider);
  const effortOptions = effortOptionsFor(descriptor, selectedModel);
  // Use the selected ref, not catalog metadata: a custom or remembered id may not be listed.
  const fastSupport = fastModeSupport(harness, model, settings.providers);
  useEffect(() => {
    if (!fastSupport.supported) setFastMode(false);
  }, [harness, model?.provider, model?.model, fastSupport.supported]);
  // A model that takes no effort disables the control and submits none; the remembered effort is
  // kept for the next model that has one.
  const noEffort = effortOptions.length === 0;
  // Keep the remembered choice when possible; an incompatible model uses its own default instead
  // of submitting a hidden, unsupported value.
  let selectedEffort: EffortLevel | '' = effort;
  if (effort && !effortOptions.includes(effort)) {
    selectedEffort = selectedModel?.defaultEffort && effortOptions.includes(selectedModel.defaultEffort) ? selectedModel.defaultEffort : '';
  }

  // The toggle state stays the user's preference (it is what gets remembered); a folder without a
  // repository simply cannot act on it. Starting waits for the probe, so a fast click cannot submit
  // the preference before it is known to be usable.
  const isolate = useWorktree && folderIsRepo === true;
  const branchPrefix = prefixChoice === CUSTOM_PREFIX ? normalizeBranchPrefix(customPrefix) : prefixChoice;
  // An unedited name follows the request's intent: a title word for word, as the user wrote it,
  // else the model's reading of the first prompt, with the prompt's own words (filler dropped)
  // standing in until that arrives.
  const promptText = prompt.trim();
  const modelName = !title.trim() && suggested?.prompt === promptText ? suggested.name : undefined;
  const autoSlug = title.trim() ? branchSlug(title) : modelName ?? (promptText ? branchNameFromText(promptText) : undefined);
  const nameSlug = branchName.trim() ? branchSlug(branchName) : autoSlug;
  const branchPreview = branchPrefix ? `${branchPrefix}/${nameSlug ?? '<session-name>'}` : undefined;

  // Only asked while the name is the dialog's to choose, and only once typing pauses.
  const wantsSuggestion = isolate && !branchName.trim() && !title.trim() && promptText.length >= 8;
  useEffect(() => {
    if (!wantsSuggestion || suggested?.prompt === promptText) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      setSuggesting(true);
      invoke('git:suggestBranchName', { prompt: promptText, model: modelRef.current })
        .then((r) => !cancelled && r?.name && setSuggested({ prompt: promptText, name: r.name }))
        .catch(() => undefined)
        .finally(() => !cancelled && setSuggesting(false));
    }, NAME_SUGGEST_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      setSuggesting(false);
    };
  }, [wantsSuggestion, promptText]);
  const ready = !needsChoice && !!projectRoot && !modelsLoading && folderIsRepo !== undefined && (!isolate || !!branchPrefix);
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

  const visionWarning =
    model && selectedModel?.supportsImages === false
      ? {
          model: formatModelName(model.provider, model.model),
          detail: descriptor.capabilities.dropsUnsupportedImages
            ? `${descriptor.name} strips the attachment before it reaches the model, so an override here alone will not help — its own model catalog has to list image input too.`
            : 'The provider may reject the request or silently ignore the image.'
        }
      : null;

  const markVisionCapable = async () => {
    if (!model) return;
    try {
      await invoke('models:setOverride', { provider: model.provider, model: model.model, supportsImages: true });
      setModels((list) => list.map((m) => (m.id === model.model && m.provider === model.provider ? { ...m, supportsImages: true } : m)));
      toast(`${formatModelName(model.provider, model.model)} is now treated as vision-capable. Undo it under Settings → Providers.`, 'success');
    } catch (e) {
      toast(`Could not save the override: ${(e as Error).message}`, 'error');
    }
  };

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

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (canDictate && (e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'Space') {
      e.preventDefault();
      dictationRef.current?.toggle();
      return;
    }
    if (e.key === 'Enter' && e.repeat && !e.shiftKey && isSharedSkillCommand(prompt)) {
      e.preventDefault();
      return;
    }
    if (completion.handleKey(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !creating && ready) {
      e.preventDefault();
      if (listShared && prompt === '/skill') updatePrompt('/skill ');
      else void create();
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

  const onPaste = (e: React.ClipboardEvent) => {
    const pasted = [...(e.clipboardData?.files ?? [])];
    if (!pasted.length) return;
    e.preventDefault();
    void addFiles(pasted);
  };

  const onFileDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!isFileDrag(e.dataTransfer) || creating) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    setFileOver(true);
  };

  const onFileDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Node | null;
    if (next && e.currentTarget.contains(next)) return;
    setFileOver(false);
  };

  const onFileDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!isFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.stopPropagation();
    setFileOver(false);
    if (creating) return;
    const dropped = extractDroppedFiles(e.dataTransfer, (name) =>
      toast(`${name} is a folder — attach the files inside it instead.`, 'error')
    );
    if (!dropped.length) return;
    void addFiles(dropped);
    promptRef.current?.focus();
  };

  const recheckModels = () => {
    forceModelRefresh.current = true;
    setModelRefresh((v) => v + 1);
    void refreshAvailability();
    if (canInvoke('harness:checkUpdates')) {
      const checkIds: HarnessId[] = harness === 'pi'
        ? ['pi', 'codex']
        : UPDATE_INSTALL_ID[harness]
          ? [harness]
          : [];
      if (checkIds.length) void checkHarnessUpdates(checkIds, { silent: true, background: true });
    }
  };

  const cliUpdateNudge = (() => {
    const own = !sdk ? harnessUpdates[harness] : undefined;
    const ownInstall = UPDATE_INSTALL_ID[harness];
    if (own?.newer && own.latest && ownInstall) {
      return {
        installId: ownInstall,
        name: descriptor.name,
        update: own,
        suffix: 'update to get newer models'
      };
    }
    if (harness === 'pi' && models.some((m) => m.provider === 'openai-codex') && harnessUpdates.codex?.newer && harnessUpdates.codex.latest && harnessUpdates.codex.updatable) {
      return {
        installId: 'codex' as const,
        name: 'Codex',
        update: harnessUpdates.codex,
        suffix: 'update to discover newer Codex models in Pi'
      };
    }
    return null;
  })();

  const installCliUpdate = async (installId: 'claude' | 'codex' | 'pi' | 'dsh', name: string) => {
    if (updatingCli) return;
    setUpdatingCli(true);
    try {
      const r = await invoke('harness:install', { id: installId });
      if (!r.ok) {
        toast(`Update failed: ${r.log.slice(-400)}`, 'error');
        return;
      }
      toast(`${name} updated; refreshing models…`, 'success');
      await refreshAvailability();
      const ids: HarnessId[] = installId === 'codex' ? ['codex', 'codex-exec', 'pi'] : [harness];
      if (canInvoke('harness:checkUpdates')) await checkHarnessUpdates(ids, { silent: true });
      forceModelRefresh.current = true;
      setModelRefresh((v) => v + 1);
    } catch (e) {
      toast(`Update failed: ${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setUpdatingCli(false);
    }
  };

  const titleEl = (
    <span className="ns-header">
      <span className="row gap8">
        <Icon name="plus" /> New session
      </span>
      <span className="ns-header-root">
        <FolderPicker value={projectRoot} choices={folderList} onChoose={chooseRoot} onBrowse={canInvoke('app:pickFolder') ? () => void browseRoot() : undefined} />
      </span>
    </span>
  );

  return (
    <Modal
      title={titleEl}
      onClose={close}
      width={860}
      dialogProps={{
        onDragOver: onFileDragOver,
        onDragLeave: onFileDragLeave,
        onDrop: onFileDrop
      }}
      overlay={
        fileOver ? (
          <div className="pane-drop pane-drop-files ns-drop-overlay" data-testid="file-drop-overlay" aria-hidden>
            <span>Drop to attach</span>
          </div>
        ) : null
      }
      footer={
        <>
          <span className="muted small ns-summary">
            {needsChoice ? 'Choose a harness' : <>{harnessCardLabel(selectedCard)} · {selectedModel?.displayName ?? model?.model ?? (modelsAfterStart ? 'Agent default' : 'Harness default')}</>}
            {isolate && branchPreview && <> · <code>{branchPreview}</code></>}
          </span>
          <span className="spacer" />
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button variant="primary" onClick={create} disabled={creating || !ready} title="Start from the prompt area with Enter">
            {creating ? <Spinner /> : <Icon name="play" />} Start session <Kbd>↵</Kbd>
          </Button>
        </>
      }
    >
      <div className="ns-toolbar">
        <Button size="sm" variant="ghost" onClick={() => promptRef.current?.focus()}>Jump to first prompt</Button>
      </div>
      <div className="ns-grid">
        <section className="ns-col">
          <div className="field">
            <span className="field-label">Harness</span>
            {needsChoice && <div role="status">Native loop is retired. Choose a harness to start.</div>}
            {availabilityError && <div className="field-hint">Could not check harnesses. <button type="button" className="link-btn" onClick={() => void refreshAvailability()}>Retry</button></div>}
            <div className="harness-cards">
              {HARNESS_GROUPS.map(({ type, cards }) => (
                <div key={type} className="harness-card-group" role="group" aria-label={type}>
                  <span className="harness-card-group-label" aria-hidden="true">{type}</span>
                  {cards.map((card) => {
                    const { descriptor: h, runtime, name } = card;
                    const key = harnessCardKey(card);
                    const status = card === selectedCard ? selectedReadiness : cardReadiness(card);
                    const showStatus = !!availability[h.id];
                    const checking = !availability[h.id] && !availabilityError;
                    const statusId = showStatus || checking ? `${harnessCardsId}-${key}` : undefined;
                    const sdkCard = runtime === 'sdk';
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`harness-card ${!needsChoice && card === selectedCard ? 'active' : ''}`}
                        aria-pressed={!needsChoice && card === selectedCard}
                        aria-label={harnessCardLabel(card)}
                        aria-describedby={statusId}
                        title={sdkCard ? 'Opt in to the Pi SDK for this chat' : h.tagline}
                        disabled={runtime !== undefined && creating}
                        onClick={() => { setNeedsChoice(false); setHarness(h.id); setPiRuntime(runtime ?? 'cli'); }}
                      >
                        <span className="harness-card-name" title={name}>{name}</span>
                        <span className="harness-card-status" id={checking ? undefined : statusId}>
                          {showStatus ? <Badge tone={status.tone} title={status.next?.detail ?? status.summary}>{status.summary}</Badge> : checking && <>
                            <Spinner size={10} />
                            <span id={statusId} hidden>{status.summary}</span>
                          </>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
            <div className="field-hint">
              {sdk ? 'Uses the Pi SDK for this chat only, with the same Pi profile. CLI arguments do not apply.' : descriptor.description}
            </div>
          </div>
          {harness === 'acp' && (
            <AcpPresetSelect presets={settings.acpAgents} value={acpAgent} onChange={setAcpAgent} />
          )}
        </section>

        <div className="ns-col-model">
          <section className="ns-col">
            <div className="ns-model-heading">
              <span className="field-label">Model</span>
              <Button size="sm" variant="ghost" icon="refresh" disabled={modelsLoading || updatingCli} onClick={recheckModels}>Recheck models and sign-in</Button>
            </div>
            {cliUpdateNudge && (
              <div className="ns-model-update" role="status">
                <span className="muted small">
                  {cliUpdateNudge.name} {cliUpdateNudge.update.latest} available — {cliUpdateNudge.update.updatable ? cliUpdateNudge.suffix : (cliUpdateNudge.update.reason ?? 'update your runtime to get newer models')}
                </span>
                {cliUpdateNudge.update.updatable && canInvoke('harness:install') && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={updatingCli}
                    onClick={() => void installCliUpdate(cliUpdateNudge.installId, cliUpdateNudge.name)}
                  >
                    {updatingCli ? <Spinner size={11} /> : `Update to ${cliUpdateNudge.update.latest}`}
                  </Button>
                )}
              </div>
            )}
            {needsSetup ? <SetupChecklist key={selectedKey} {...setupProps} /> : <>
            {setupNotice && <SetupChecklist key={selectedKey} {...setupProps} compact />}
            {modelsError && !modelsAfterStart && !sdk && !setupNotice && <p className="muted small ns-model-notice">Any listed suggestions may be fallbacks, not verified account access. If a model is rejected, recheck your sign-in.</p>}
            <ModelPicker
              models={models}
              loading={modelsLoading}
              error={modelsError}
              selected={model}
              // The first prompt takes focus on open, so the dialog can be typed into straight away.
              autoFocus={false}
              clearOption={{ label: modelsAfterStart ? 'Agent default (choose after start)' : 'Harness default' }}
              // No onSelectCustom here: a new session starts on a listed model only; an unlisted id is switched in the header afterwards.
              onSelect={(m) => setModel(m ? { provider: m.provider, model: m.id } : undefined)}
            />
            </>}
          </section>

          <section className="ns-span2 ns-run-options">
            <Field label="Reasoning effort">
              <select value={selectedEffort} onChange={(e) => setEffort(e.target.value as EffortLevel | '')} disabled={!descriptor.capabilities.effort || noEffort} title={noEffort ? `${selectedModel?.displayName ?? 'This model'} does not support reasoning effort` : undefined}>
                <option value="">{noEffort ? 'Not supported' : 'Default'}</option>
                {effortOptions.map((l) => (
                  <option key={l} value={l}>
                    {l}
                  </option>
                ))}
              </select>
            </Field>
            <div className="field">
              <label className="field-label" htmlFor={permissionsId}>Permissions</label>
              <select
                id={permissionsId}
                aria-describedby={permissionsHintId}
                value={mode}
                onChange={(e) => setMode(e.target.value as PermissionMode)}
              >
                {modes.map((m) => (
                  <option key={m} value={m}>
                    {PERMISSION_MODE_LABELS[m].label}
                  </option>
                ))}
              </select>
              <span id={permissionsHintId} className="field-hint">{permissionModeHint(harness, mode)}</span>
            </div>
            <div className="field ns-fast-mode" role="group" aria-labelledby={fastModeLabelId}>
              <span id={fastModeLabelId} className="field-label">Fast mode</span>
              <div className="ns-fast-mode-control">
                <Toggle checked={fastSupport.supported && fastMode} onChange={setFastMode} disabled={creating || modelsLoading || !fastSupport.supported} ariaLabel="Fast mode" />
              </div>
              <span className="field-hint">{FAST_MODE_COST_WARNING}</span>
              {!fastSupport.supported && <span className="field-hint">{fastSupport.reason ?? 'Fast mode is not supported on this route.'}</span>}
            </div>
            {!descriptor.capabilities.approvals && mode !== 'plan' && <div className="ns-span2 callout warn">This harness cannot ask for approval; the sandbox mode is the only safety boundary.</div>}
          </section>
        </div>

        <section className="ns-span2">
          <div className="field">
            <label className="field-label" htmlFor={promptId}>First prompt (optional)</label>
            {(images.length > 0 || files.length > 0) && (
              <div className="ns-attachments">
                <ComposerAttachments
                  images={images}
                  files={files}
                  visionWarning={visionWarning}
                  onMarkVisionCapable={() => void markVisionCapable()}
                  onRemoveImage={(i) => setImages((current) => current.filter((_, j) => j !== i))}
                  onRemoveFile={(i) => setFiles((current) => current.filter((_, j) => j !== i))}
                />
              </div>
            )}
            <div className={`ns-prompt-box ns-composer-box${fileOver ? ' is-drag-over' : ''}`}>
              {completion.popovers}
              <textarea
                id={promptId}
                ref={promptRef}
                autoFocus
                rows={2}
                value={prompt}
                {...completion.textareaProps}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
                placeholder="What should the agent do?"
                spellCheck
              />
              <div className="ns-prompt-actions">
                <button
                  type="button"
                  className="icon-btn ns-prompt-attach"
                  title="Attach files or images (or drag & drop)"
                  aria-label="Attach files"
                  disabled={creating}
                  onClick={() => fileInputRef.current?.click()}
                >
                  <Icon name="plus" size={16} />
                </button>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  hidden
                  onChange={(e) => {
                    if (e.target.files) void addFiles([...e.target.files]);
                    e.target.value = '';
                  }}
                />
                <span className="ns-prompt-hint muted small">
                  {canSearchProject && '@ files · '}{listShared && '/ skills · '}
                  {canDictate ? `Drop, paste, or attach files · ${modKey}+Shift+Space to dictate` : 'Drop, paste, or attach files and images'}
                </span>
                <span className="spacer" />
                {canDictate && (
                  <DictationControl
                    ref={dictationRef}
                    onText={insertDictation}
                    onLiveUpdate={applyLiveDictation}
                    onLiveCancel={cancelLiveDictation}
                    onPhaseChange={(phase) => { dictationPhaseRef.current = phase; }}
                    optionsLabel="Prompt options"
                    onOpenVoiceSettings={close}
                    disabled={creating}
                    menuItems={(closeMenu) => (
                      <MenuItem onClick={() => { closeMenu(); fileInputRef.current?.click(); }}>
                        Attach files
                      </MenuItem>
                    )}
                  />
                )}
              </div>
            </div>
          </div>
          {harness !== 'antigravity' && <Field
            label={<span className="row gap6"><Icon name="target" size={13} /> Goal (optional)</span>}
            hint="A persistent objective. The session keeps continuing until the agent proves it is done or the iteration guard trips. On a harness that has its own /goal command, the objective is handed to that harness instead and the guard does not apply."
          >
            <textarea rows={2} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="e.g. Make the test suite pass and open a PR" />
          </Field>}
        </section>

        <section className="ns-span2 ns-workspace">
          <Toggle
            checked={isolate}
            onChange={setUseWorktree}
            disabled={folderIsRepo !== true}
            label={
              <span className="ns-toggle-text">
                <span className="ns-toggle-title">Isolate in a git worktree</span>
                <span className="muted small">
                  {folderIsRepo === false
                    ? 'Unavailable — this folder is not a git repository.'
                    : folderIsRepo === undefined
                      ? 'Checking the folder…'
                      : 'Work on a new branch in .vocs-code/worktrees. Your current checkout stays untouched.'}
                </span>
              </span>
            }
          />
          {isolate && (
            <div className="ns-worktree">
              <div className="ns-worktree-row">
                <div className="field">
                  <span className="field-label">New branch</span>
                  <div className="ns-branch-input">
                    <select className="ns-branch-prefix" aria-label="Branch prefix" value={prefixChoice} onChange={(e) => choosePrefix(e.target.value)}>
                      {prefixOptions.map((p) => (
                        <option key={p} value={p}>
                          {p}/
                        </option>
                      ))}
                      <option value={CUSTOM_PREFIX}>Custom…</option>
                    </select>
                    {prefixChoice === CUSTOM_PREFIX && (
                      <>
                        <input
                          className="ns-branch-custom"
                          aria-label="Custom branch prefix"
                          value={customPrefix}
                          onChange={(e) => setCustomPrefix(e.target.value)}
                          placeholder="prefix"
                          autoFocus
                          // Sized to its text, so the "/" sits right after the prefix like the chip's.
                          style={{ width: `calc(${Math.max(customPrefix.length, 6)}ch + 12px)` }}
                        />
                        <span className="ns-branch-sep" aria-hidden="true">/</span>
                      </>
                    )}
                    <input className="ns-branch-name" aria-label="Branch name" value={branchName} onChange={(e) => setBranchName(e.target.value)} placeholder={autoSlug ?? 'session-name'} />
                  </div>
                </div>
                <Field label="From">
                  <select aria-label="Base branch" value={base} onChange={(e) => setBase(e.target.value)}>
                    {!folderBranches.current && <option value="">Current HEAD</option>}
                    {folderBranches.branches.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <div className="ns-worktree-hint muted small">
                {branchPreview ? (
                  <>
                    <span className="row gap6">
                      <Icon name="branch" size={12} /> Creates <code>{branchPreview}</code> in <code>.vocs-code/worktrees/{nameSlug ?? '<session-name>'}</code>
                      {suggesting && <span className="row gap6" title="Naming the branch from what the first prompt asks for"><Spinner size={10} /> naming from your prompt…</span>}
                    </span>
                    {prefixChoice === CUSTOM_PREFIX && <span>The new prefix is saved to your prefixes when the session starts.</span>}
                  </>
                ) : customPrefix.trim() ? (
                  'Not a valid branch prefix: use letters, digits, ".", "_" or "-", with "/" between parts.'
                ) : (
                  'Type a prefix, such as bug or team/feat.'
                )}
              </div>
            </div>
          )}
        </section>

        <section className="ns-span2">
          <button type="button" className="link-btn" onClick={() => setAdvanced((v) => !v)}>
            <Icon name={advanced ? 'chevron' : 'chevronRight'} size={12} /> Advanced
          </button>
          {advanced && (
            <div className="advanced">
              <Field label="Session title">
                <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Auto from first prompt" />
              </Field>
              <Field
                label={descriptor.capabilities.systemPrompt ? 'Append to system prompt' : 'Session instructions'}
                hint={descriptor.capabilities.systemPrompt ? undefined : "Sent with the first message; does not replace the harness's own system prompt."}
              >
                <textarea rows={2} value={appendSystemPrompt} onChange={(e) => setAppendSystemPrompt(e.target.value)} />
              </Field>
              <Field label="Budget cap (USD)" hint="Enforced by the Claude harness; shown as a warning elsewhere.">
                <input type="number" min={0} step={0.5} value={maxBudget} onChange={(e) => setMaxBudget(e.target.value)} />
              </Field>
            </div>
          )}
        </section>
      </div>
    </Modal>
  );
}
