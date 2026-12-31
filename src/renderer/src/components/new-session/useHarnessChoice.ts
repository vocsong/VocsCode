/** What the new session runs on: the harness, its models and readiness, and the model, effort, speed and permission level picked. */
import { useEffect, useRef, useState } from 'react';
import type { AppSettings, EffortLevel, HarnessId, ModelInfo, ModelRef, PermissionMode, PiRuntime } from '../../../../shared/types';
import { fastModeSupport } from '../../../../shared/fast-mode';
import { closestPermissionMode, effortOptionsFor } from '../../../../shared/harness-meta';
import { modelName as formatModelName } from '../../../../shared/model-names';
import { rememberedModel, type NewSessionDefaults } from '../../../../shared/session-defaults';
import { harnessPinned, setupReadiness } from '../../../../shared/setup-steps';
import { invoke } from '../../api';
import { HARNESS_CARDS, harnessCardKey, harnessCardSetupName, type HarnessCard } from '../../harness-cards';
import { useStore } from '../../store';

export type HarnessChoice = ReturnType<typeof useHarnessChoice>;

export function useHarnessChoice(settings: AppSettings, projectRoot: string, initial: NewSessionDefaults) {
  const availability = useStore((s) => s.availability);
  const toast = useStore((s) => s.toast);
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
  const rediscoverModels = () => {
    forceModelRefresh.current = true;
    setModelRefresh((v) => v + 1);
  };
  const [model, setModel] = useState<ModelRef | undefined>(initial.model);
  // The branch-name suggestion fires after a typing pause; it asks with the model picked by then,
  // not the one (possibly still loading) when typing started.
  const modelRef = useRef(model);
  modelRef.current = model;
  const [effort, setEffort] = useState<EffortLevel | ''>(initial.effort);
  const [fastMode, setFastMode] = useState(false);
  const [mode, setMode] = useState<PermissionMode>(initial.permissionMode);
  const [acpAgent, setAcpAgent] = useState(initial.acpAgent ?? settings.acpAgents[0]?.id ?? 'dsh');

  /** Another folder's remembered choices; the model follows from the harness and folder below. */
  const applyDefaults = (next: NewSessionDefaults) => {
    setNeedsChoice(next.harness === 'native');
    setHarness(next.harness === 'native' ? 'pi' : next.harness);
    setPiRuntime('cli');
    setEffort(next.effort);
    setMode(next.permissionMode);
    if (next.acpAgent) setAcpAgent(next.acpAgent);
  };
  const chooseCard = ({ descriptor: { id }, runtime }: HarnessCard) => {
    setNeedsChoice(false);
    setHarness(id);
    setPiRuntime(runtime ?? 'cli');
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

  return {
    settings, needsChoice, harness, piRuntime, sdk, chooseCard, acpAgent, setAcpAgent, applyDefaults,
    selectedCard, selectedKey, descriptor, modes, modelsAfterStart, cardReadiness, selectedReadiness,
    models, modelsLoading, modelsError, rediscoverModels, model, setModel, modelRef, selectedModel, markVisionCapable,
    setEffort, effortOptions, noEffort, selectedEffort, fastSupport, fastMode, setFastMode, mode, setMode
  };
}
