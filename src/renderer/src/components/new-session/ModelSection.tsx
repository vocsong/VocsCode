/** The model picker, or the setup steps that stand in its way, with the recheck and CLI-update actions. */
import { useState } from 'react';
import type { AppSettings, HarnessId } from '../../../../shared/types';
import { HARNESS_PATH_SETTING } from '../../../../shared/setup-steps';
import { canInvoke, invoke } from '../../api';
import { harnessCardSetupName } from '../../harness-cards';
import { useStore } from '../../store';
import { ModelPicker } from '../ModelPicker';
import { SetupChecklist, type PathSetting } from '../setup/SetupChecklist';
import { openHarnessRow } from '../setup/harness-row-request';
import { Button, Spinner } from '../ui';
import type { HarnessChoice } from './useHarnessChoice';

/** Maps harnesses with npm-distributed CLIs to their `harness:install` target id. */
const UPDATE_INSTALL_ID: Partial<Record<HarnessId, 'claude' | 'codex' | 'pi' | 'dsh'>> = {
  claude: 'claude',
  codex: 'codex',
  'codex-exec': 'codex',
  pi: 'pi',
  acp: 'dsh'
};

export function ModelSection({ choice, close }: { choice: HarnessChoice; close: () => void }) {
  const {
    settings, needsChoice, harness, sdk, selectedCard, selectedKey, descriptor, modelsAfterStart, selectedReadiness,
    models, modelsLoading, modelsError, rediscoverModels, model, setModel
  } = choice;
  const harnessUpdates = useStore((s) => s.harnessUpdates);
  const checkHarnessUpdates = useStore((s) => s.checkHarnessUpdates);
  const refreshAvailability = useStore((s) => s.refreshAvailability);
  const [updatingCli, setUpdatingCli] = useState(false);
  const toast = useStore((s) => s.toast);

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
    onSettled: rediscoverModels,
    onOpenSettings: () => { close(); openHarnessRow(selectedKey); },
    onGuide: () => useStore.getState().openOnboarding(harness),
  };

  const recheckModels = () => {
    rediscoverModels();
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
      rediscoverModels();
    } catch (e) {
      toast(`Update failed: ${e instanceof Error ? e.message : String(e)}`, 'error');
    } finally {
      setUpdatingCli(false);
    }
  };

  return (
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
  );
}
