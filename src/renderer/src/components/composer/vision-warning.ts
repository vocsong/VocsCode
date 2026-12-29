/** Text-only model warning for attached images, shared by the composer and question cards. */
import { HARNESS_BY_ID } from '../../../../shared/harness-meta';
import { modelName } from '../../../../shared/model-names';
import type { ModelInfo, SessionMeta } from '../../../../shared/types';
import { invoke } from '../../api';
import { useSessionModels } from '../../models';
import { useStore } from '../../store';
import type { VisionWarningInfo } from './ComposerAttachments';

export function useVisionWarning(session: SessionMeta): { currentInfo: ModelInfo | undefined; visionWarning: VisionWarningInfo | null; markVisionCapable: () => Promise<void> } {
  const toast = useStore((s) => s.toast);
  const { models } = useSessionModels(session);
  const harness = HARNESS_BY_ID[session.config.harness];
  const currentModel = session.activeModel ?? session.config.model;
  const currentInfo = models.find((m) => currentModel && m.id === currentModel.model && m.provider === currentModel.provider);

  // Only warn when the catalog is explicit. An unknown capability (undefined) is not a claim.
  const visionWarning =
    currentModel && currentInfo?.supportsImages === false
      ? {
          model: modelName(currentModel.provider, currentModel.model),
          detail: harness.capabilities.dropsUnsupportedImages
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
  return { currentInfo, visionWarning, markVisionCapable };
}
