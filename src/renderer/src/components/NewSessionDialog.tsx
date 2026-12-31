/** New session dialog: project directory, harness, model, permission mode and worktree isolation (with its branch prefix). */
import React, { useMemo, useState } from 'react';
import { canInvoke, invoke } from '../api';
import { extractDroppedFiles, isFileDrag } from '../attachments';
import { folderChoicesSelector } from '../folderChoices';
import { harnessCardLabel } from '../harness-cards';
import { useStore } from '../store';
import { FolderPicker } from './FolderPicker';
import { FirstPrompt } from './new-session/FirstPrompt';
import { HarnessCards } from './new-session/HarnessCards';
import { ModelSection } from './new-session/ModelSection';
import { RunOptions } from './new-session/RunOptions';
import { useNewSession } from './new-session/useNewSession';
import { WorkspaceSection } from './new-session/WorkspaceSection';
import { Button, Field, Icon, Kbd, Modal, Spinner } from './ui';

export function NewSessionDialog() {
  const {
    projectRoot, choice, draft, workspace, close, create, creating, ready,
    title, setTitle, appendSystemPrompt, setAppendSystemPrompt, maxBudget, setMaxBudget
  } = useNewSession();
  const { needsChoice, selectedCard, descriptor, selectedModel, model, modelsAfterStart } = choice;
  const { isolate, branchPreview } = workspace;
  const { addFiles, promptRef } = draft;
  const toast = useStore((s) => s.toast);
  const [advanced, setAdvanced] = useState(false);
  const [fileOver, setFileOver] = useState(false);

  // Every folder the sidebar knows, once each and most recently worked in first, whichever layout the
  // sidebar is in; the current one is listed even before it has a session.
  const folderList = useStore(useMemo(() => folderChoicesSelector(projectRoot), [projectRoot]));
  const chooseRoot = (root: string) => useStore.setState({ newSessionRoot: root });
  const browseRoot = async () => {
    try {
      const r = await invoke('app:pickFolder', { defaultPath: projectRoot || undefined });
      if (r.path) chooseRoot(r.path);
    } catch (e) {
      toast(String((e as Error).message ?? e), 'error');
    }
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
        <HarnessCards choice={choice} creating={creating} />
        <div className="ns-col-model">
          <ModelSection choice={choice} close={close} />
          <RunOptions choice={choice} creating={creating} />
        </div>
        <FirstPrompt draft={draft} choice={choice} fileOver={fileOver} creating={creating} ready={ready} create={create} close={close} />
        <WorkspaceSection workspace={workspace} />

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
