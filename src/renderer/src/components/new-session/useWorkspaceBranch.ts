/** Where the new session works: whether it isolates in a git worktree, and the branch that worktree gets. */
import { useEffect, useState, type RefObject } from 'react';
import type { AppSettings, ModelRef } from '../../../../shared/types';
import { branchNameFromText, branchPrefixOptions, branchSlug, normalizeBranchPrefix } from '../../../../shared/branch-prefix';
import { withFolderSessionDefaults, type NewSessionDefaults } from '../../../../shared/session-defaults';
import { invoke } from '../../api';
import { useStore } from '../../store';

/** The prefix select's "Custom…" option; never a valid prefix itself (`:` cannot be in a ref). */
export const CUSTOM_PREFIX = ':custom';

/** How long typing must pause before the first prompt is sent to the background model for a branch name. */
const NAME_SUGGEST_DELAY_MS = 700;

export type WorkspaceBranch = ReturnType<typeof useWorkspaceBranch>;

export function useWorkspaceBranch({ settings, projectRoot, initial, title, prompt, modelRef }: {
  settings: AppSettings;
  projectRoot: string;
  initial: NewSessionDefaults;
  title: string;
  prompt: string;
  modelRef: RefObject<ModelRef | undefined>;
}) {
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

  const applyDefaults = (next: NewSessionDefaults) => {
    setUseWorktree(next.useWorktree);
    setPrefixChoice(next.branchPrefix);
    setCustomPrefix('');
    setFolderBranches({ branches: [] });
    setBase('');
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

  return {
    folderIsRepo, useWorktree, setUseWorktree, isolate, applyDefaults,
    prefixOptions, prefixChoice, choosePrefix, customPrefix, setCustomPrefix, branchPrefix,
    branchName, setBranchName, autoSlug, nameSlug, branchPreview, suggesting, folderBranches, base, setBase
  };
}
