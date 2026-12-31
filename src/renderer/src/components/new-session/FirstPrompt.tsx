/** The first message with its attachments and dictation, and the optional goal under it. */
import React, { useId, useRef } from 'react';
import { modelName as formatModelName } from '../../../../shared/model-names';
import { isSharedSkillCommand } from '../../../../shared/shared-skills';
import { modKey } from '../../api';
import { ComposerAttachments } from '../composer/ComposerAttachments';
import { DictationControl } from '../DictationControl';
import { Field, Icon, MenuItem } from '../ui';
import type { FirstPromptDraft } from './useFirstPrompt';
import type { HarnessChoice } from './useHarnessChoice';

export function FirstPrompt({ draft, choice, fileOver, creating, ready, create, close }: {
  draft: FirstPromptDraft;
  choice: HarnessChoice;
  fileOver: boolean;
  creating: boolean;
  ready: boolean;
  create: () => Promise<void>;
  close: () => void;
}) {
  const { harness, descriptor, model, selectedModel, markVisionCapable } = choice;
  const {
    prompt, updatePrompt, listShared, canSearchProject, completion, images, setImages, files, setFiles, addFiles, goal, setGoal, promptRef,
    canDictate, dictationRef, dictationPhaseRef, insertDictation, applyLiveDictation, cancelLiveDictation
  } = draft;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const promptId = useId();

  const visionWarning =
    model && selectedModel?.supportsImages === false
      ? {
          model: formatModelName(model.provider, model.model),
          detail: descriptor.capabilities.dropsUnsupportedImages
            ? `${descriptor.name} strips the attachment before it reaches the model, so an override here alone will not help — its own model catalog has to list image input too.`
            : 'The provider may reject the request or silently ignore the image.'
        }
      : null;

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

  const onPaste = (e: React.ClipboardEvent) => {
    const pasted = [...(e.clipboardData?.files ?? [])];
    if (!pasted.length) return;
    e.preventDefault();
    void addFiles(pasted);
  };

  return (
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
  );
}
