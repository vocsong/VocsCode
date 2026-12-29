/** Interactive permission approval and structured question cards rendered inside transcripts. */
import React, { useEffect, useId, useRef, useState } from 'react';
import { insertTranscript } from '../../../../shared/dictation';
import { ANSWER_IMAGE_EXTENSIONS, ANSWER_IMAGE_FORMATS, MAX_ANSWER_IMAGES, answerAcceptsImages, isAccepted, validateQuestionResponse } from '../../../../shared/question-response';
import type { ApprovalRequest, ApprovalResponse, AttachedFile, FileChange, ImageAttachment, SessionMeta, TranscriptItem } from '../../../../shared/types';
import { invoke } from '../../api';
import { extractDroppedFiles, isFileDrag, readAttachments } from '../../attachments';
import { useCanInvoke } from '../../capabilities';
import { fmtStampFull } from '../../format';
import { useStore } from '../../store';
import { DictationButton, type DictationHandle, type DictationPhase } from '../DictationControl';
import { ComposerAttachments } from '../composer/ComposerAttachments';
import { useVisionWarning } from '../composer/vision-warning';
import { DiffView } from '../DiffView';
import { HarnessPill } from '../SessionTitle';
import { Badge, Button, Icon } from '../ui';
import { Stamp, type OnImageExpand } from './shared';
import { ImageStrip } from './ToolImages';

const noExpand: OnImageExpand = () => undefined;

export function ApprovalCard({ item, sessionId, onImageExpand = noExpand }: { item: Extract<TranscriptItem, { kind: 'approval' }>; sessionId: string; onImageExpand?: OnImageExpand }) {
  const req = item.request;
  // A view-only or browser client cannot answer: it says where the decision has to be made.
  const mayRespond = useCanInvoke('approvals:respond');
  // Persisted or copied cards can refer to another session. They are history, not actionable here.
  const historical = req.sessionId !== sessionId;
  const canRespond = mayRespond && !historical;
  const canDictate = useCanInvoke('dictation:transcribe') && canRespond;
  const toast = useStore((s) => s.toast);
  const [note, setNote] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [multiAnswers, setMultiAnswers] = useState<Record<string, string[]>>({});
  const [editedCommand, setEditedCommand] = useState<string | null>(null);
  const [responseState, setResponseState] = useState<'idle' | 'sending' | 'sent'>('idle');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [activeMic, setActiveMic] = useState<string | null>(null);
  const [images, setImages] = useState<ImageAttachment[]>([]);
  // Session metadata changes all the time; only a card with pictures to warn about follows it.
  const session = useStore((s) => images.length ? s.sessions.find((candidate) => candidate.id === sessionId) : undefined);
  const [readingImages, setReadingImages] = useState(0);
  const [imageOver, setImageOver] = useState(false);
  const imageInput = useRef<HTMLInputElement>(null);
  useEffect(() => setValidationError(null), [answers, multiAnswers, note, images]);
  const responding = useRef(false);
  const micHandles = useRef<Record<string, DictationHandle | null>>({});
  const answerInputs = useRef<Record<string, HTMLInputElement | null>>({});
  const noteRef = useRef<HTMLTextAreaElement | null>(null);
  const fieldId = useId();
  const decided = !!item.decision;
  const locked = decided || !canRespond || responseState !== 'idle';
  const takesImages = !decided && canRespond && answerAcceptsImages(req);
  const addImages = async (picked: File[]) => {
    if (locked) return;
    const usable = picked.filter((file) => {
      if (file.type in ANSWER_IMAGE_EXTENSIONS) return true;
      toast(`${file.name} was not attached. An answer takes ${ANSWER_IMAGE_FORMATS} images.`, 'error');
      return false;
    });
    const room = Math.max(0, MAX_ANSWER_IMAGES - images.length - readingImages);
    if (usable.length > room) toast(`An answer takes at most ${MAX_ANSWER_IMAGES} images. ${usable.length - room} not attached.`, 'error');
    const list = usable.slice(0, room);
    if (!list.length) return;
    setReadingImages((n) => n + list.length);
    try {
      const added = await readAttachments(list, (message) => toast(message, 'error'));
      setImages((current) => [...current, ...added.images]);
    } finally {
      setReadingImages((n) => n - list.length);
    }
  };
  const onPaste = (e: React.ClipboardEvent) => {
    const pasted = [...(e.clipboardData?.files ?? [])];
    // Office apps add a picture of the copied text; the text is what was meant. A copied image or file has no such pair.
    if (!pasted.length || (e.clipboardData.getData('text/plain').trim() && e.clipboardData.getData('text/html'))) return;
    e.preventDefault();
    void addImages(pasted);
  };
  // `preventDefault` also tells the pane behind the card that this drop is not for its composer.
  const onDragOver = (e: React.DragEvent) => {
    if (!isFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = locked ? 'none' : 'copy';
    setImageOver(!locked);
  };
  const onDragLeave = (e: React.DragEvent) => {
    if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setImageOver(false);
  };
  const onDrop = (e: React.DragEvent) => {
    if (!isFileDrag(e.dataTransfer)) return;
    e.preventDefault();
    setImageOver(false);
    void addImages(extractDroppedFiles(e.dataTransfer, (name) => toast(`${name} is a folder. Drop the images inside it instead.`, 'error')));
  };
  const onMicPhase = (key: string, phase: DictationPhase) => {
    setActiveMic((current) => (phase !== 'idle' ? key : current === key ? null : current));
  };
  const handleDictationShortcut = (key: string) => (e: React.KeyboardEvent) => {
    if (canDictate && !locked && (e.ctrlKey || e.metaKey) && e.shiftKey && e.code === 'Space') {
      e.preventDefault();
      micHandles.current[key]?.toggle();
    }
  };
  const insertAnswerTranscript = (qId: string, fallbackValue: string, said: string) => {
    const el = answerInputs.current[qId];
    const current = el?.value ?? fallbackValue;
    const { text: next, caret } = insertTranscript(current, el?.selectionStart ?? current.length, el?.selectionEnd ?? current.length, said);
    setAnswers((prev) => ({ ...prev, [qId]: next }));
    requestAnimationFrame(() => {
      const box = answerInputs.current[qId];
      if (!box) return;
      box.focus();
      box.setSelectionRange(caret, caret);
    });
  };
  const insertNoteTranscript = (said: string) => {
    const el = noteRef.current;
    const current = el?.value ?? note;
    const { text: next, caret } = insertTranscript(current, el?.selectionStart ?? current.length, el?.selectionEnd ?? current.length, said);
    setNote(next);
    requestAnimationFrame(() => {
      const box = noteRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(caret, caret);
    });
  };
  const questionComment = req.kind === 'question' && req.supportsQuestionComment !== false;
  const hasMultiAnswer = Object.values(multiAnswers).some((selected) => selected.length > 0);
  const emptyQuestion = questionComment && !Object.values(answers).some((answer) => answer.trim()) && !hasMultiAnswer && !note.trim() && !images.length;
  const noteLabel = req.kind === 'question' ? 'Additional context (optional)' : 'Note for the agent (sent with Deny only)';
  const savedImages = item.decision?.images ?? [];
  const decisionKind = req.options.find((o) => o.id === item.decision?.optionId)?.kind ?? item.decision?.optionId ?? '';
  const respond = (optionId: string) => {
    if (locked || responding.current) return;
    const option = req.options.find((o) => o.id === optionId);
    const sendsNote = questionComment || (req.kind !== 'question' && (option?.kind === 'deny' || option?.kind === 'deny_always'));
    const decision: ApprovalResponse = { optionId, note: sendsNote ? note.trim() || undefined : undefined };
    if (req.questions?.length) {
      decision.answers = answers;
      if (req.questions.some((q) => q.multiSelect)) decision.multiAnswers = multiAnswers;
    }
    if (editedCommand !== null && editedCommand !== req.command && req.input && typeof req.input === 'object') decision.updatedInput = { ...(req.input as Record<string, unknown>), command: editedCommand };
    if (images.length && isAccepted(req, decision)) decision.images = images;
    try {
      validateQuestionResponse(req, decision);
    } catch (error) {
      setValidationError(error instanceof Error ? error.message : String(error));
      return;
    }
    responding.current = true;
    setResponseState('sending');
    void invoke('approvals:respond', { sessionId, requestId: req.id, decision }).then(() => {
      // Keep the draft locked until the persisted decision arrives, not just until IPC resolves.
      setResponseState('sent');
    }).catch((e: unknown) => {
      responding.current = false;
      setResponseState('idle');
      toast(`Approval could not be sent: ${e instanceof Error ? e.message : String(e)}`, 'error');
    });
  };
  return (
    <div className={`approval ${decided ? 'decided' : 'pending'}${imageOver && takesImages ? ' image-over' : ''}`} {...(takesImages ? { onPaste, onDragOver, onDragLeave, onDrop } : {})}>
      <div className="approval-head">
        <span className="approval-glyph"><Icon name="shield" size={14} /></span>
        <span className="approval-heading">
          <span className="approval-title">{req.title}</span>
          {req.description && <span className="approval-desc">{req.description}</span>}
        </span>
        <Stamp ts={item.ts} className="approval-time" detail={item.decidedAt ? `answered ${fmtStampFull(item.decidedAt)}` : undefined} />
        <HarnessPill harness={req.harness} />
        {decided && <Badge tone={/deny|reject|cancel/.test(decisionKind) ? 'red' : 'green'}>{labelFor(req, item.decision!.optionId)}</Badge>}
      </div>
      {req.command !== undefined && (
        decided ? (
          <pre className="approval-cmd mono">{req.command}</pre>
        ) : (
          <textarea className="approval-cmd mono editable" aria-label="Command" disabled={locked} value={editedCommand ?? req.command} onChange={(e) => setEditedCommand(e.target.value)} rows={Math.min(6, (req.command.match(/\n/g)?.length ?? 0) + 1)} spellCheck={false} />
        )
      )}
      {req.cwd && req.command !== undefined && <div className="approval-cwd muted small">in {req.cwd}</div>}
      {req.changes?.length ? <ChangesPreview changes={req.changes} /> : null}
      {req.questions?.map((q, qi) => {
        const questionId = `${fieldId}-question-${qi}`;
        const skipped = /deny|reject|cancel/.test(decisionKind);
        const savedAnswer = skipped ? undefined : item.decision?.answers?.[q.id]?.trim() || undefined;
        const savedMulti = skipped ? undefined : item.decision?.multiAnswers?.[q.id]?.filter(Boolean);
        const savedOption = !q.secret && !q.multiSelect && q.options?.find((o) => o.label === savedAnswer);
        const savedMultiOptions = !q.secret && q.multiSelect && savedMulti?.length
          ? savedMulti.map((label) => ({ label, description: q.options?.find((o) => o.label === label)?.description }))
          : [];
        const hasSaved = Boolean(savedAnswer || savedMulti?.length);
        return (
          <div key={q.id} className="approval-question" role="group" aria-labelledby={questionId}>
            {q.header && <div className="approval-qhead">{q.header}</div>}
            <div className="approval-qtext" id={questionId}>{q.question}</div>
            {decided ? (
              hasSaved ? (
                q.secret ? (
                  <div className="approval-answer"><span>Answer hidden</span></div>
                ) : q.multiSelect ? (
                  <div className="approval-answer">
                    {savedMultiOptions.map((opt) => (
                      <div key={opt.label} className="approval-answer-item">
                        <span>{opt.label}</span>
                        {opt.description && <span className="approval-choice-desc">{opt.description}</span>}
                      </div>
                    ))}
                    {savedAnswer && <div className="approval-answer-item"><span>{savedAnswer}</span></div>}
                  </div>
                ) : (
                  <div className="approval-answer">
                    <span>{savedAnswer}</span>
                    {savedOption && savedOption.description && <span className="approval-choice-desc">{savedOption.description}</span>}
                  </div>
                )
              ) : savedImages.length && req.questions?.length === 1 ? null : <div className="muted small">No answer provided</div>
            ) : (
              <>
                {q.multiSelect && q.options?.length ? <div className="approval-qhint muted small">Select one or more</div> : null}
                {q.options?.length ? (
                  <div className="approval-qopts">
                    {q.options.map((o, oi) => {
                      const descriptionId = `${questionId}-option-${oi}`;
                      const selected = q.multiSelect ? (multiAnswers[q.id]?.includes(o.label) ?? false) : answers[q.id] === o.label;
                      return (
                        <button
                          key={o.label}
                          type="button"
                          className={`approval-choice ${selected ? 'active' : ''}`}
                          disabled={locked}
                          onClick={() => {
                            if (q.multiSelect) {
                              const prev = multiAnswers[q.id] ?? [];
                              const next = prev.includes(o.label) ? prev.filter((label) => label !== o.label) : [...prev, o.label];
                              setMultiAnswers(next.length ? { ...multiAnswers, [q.id]: next } : Object.fromEntries(Object.entries(multiAnswers).filter(([id]) => id !== q.id)));
                            } else {
                              setAnswers(answers[q.id] === o.label ? Object.fromEntries(Object.entries(answers).filter(([id]) => id !== q.id)) : { ...answers, [q.id]: o.label });
                            }
                          }}
                          aria-label={o.label}
                          aria-pressed={selected}
                          aria-describedby={o.description ? descriptionId : undefined}
                        >
                          <span className="approval-choice-label">{o.label}{selected && <Icon name="check" size={14} />}</span>
                          {o.description && <span className="approval-choice-desc" id={descriptionId}>{o.description}</span>}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
                {(q.allowOther || !q.options?.length) && (() => {
                  const inputId = `${questionId}-other`;
                  const micKey = `q:${q.id}`;
                  const customValue = q.multiSelect ? (answers[q.id] ?? '') : (answers[q.id] && !q.options?.some((o) => o.label === answers[q.id]) ? answers[q.id] : '');
                  return (
                    <div className="approval-field">
                      <div className="approval-field-head">
                        <label htmlFor={inputId}>Type an answer</label>
                        {canDictate && !q.secret && (
                          <DictationButton
                            ref={(h) => { micHandles.current[micKey] = h; }}
                            onText={(said) => insertAnswerTranscript(q.id, customValue, said)}
                            disabled={locked || (activeMic !== null && activeMic !== micKey)}
                            compact
                            showCancel
                            testId={`question-dictation-${q.id}`}
                            onPhaseChange={(phase) => onMicPhase(micKey, phase)}
                          />
                        )}
                      </div>
                      <input
                        ref={(el) => { answerInputs.current[q.id] = el; }}
                        id={inputId}
                        type={q.secret ? 'password' : 'text'}
                        placeholder="Type an answer"
                        aria-describedby={questionId}
                        disabled={locked}
                        value={customValue}
                        onChange={(e) => setAnswers({ ...answers, [q.id]: e.target.value })}
                        onKeyDown={!q.secret ? handleDictationShortcut(micKey) : undefined}
                      />
                    </div>
                  );
                })()}
              </>
            )}
          </div>
        );
      })}
      {decided && item.decision?.note && (
        <div className="approval-saved-note">
          <div className="approval-note-label">{req.kind === 'question' ? 'Additional context' : 'Note for the agent'}</div>
          <div>{item.decision.note}</div>
        </div>
      )}
      {!decided && (req.kind !== 'question' || questionComment) && (() => {
        const noteId = `${fieldId}-note`;
        const showNoteDictation = canDictate && req.kind === 'question' && questionComment;
        return (
          <div className="approval-field">
            <div className="approval-field-head">
              <label htmlFor={noteId}>{noteLabel}</label>
              {showNoteDictation && (
                <DictationButton
                  ref={(h) => { micHandles.current['note'] = h; }}
                  onText={insertNoteTranscript}
                  disabled={locked || (activeMic !== null && activeMic !== 'note')}
                  compact
                  showCancel
                  testId="question-note-dictation"
                  onPhaseChange={(phase) => onMicPhase('note', phase)}
                />
              )}
            </div>
            <textarea
              ref={noteRef}
              id={noteId}
              className="approval-note"
              rows={2}
              disabled={locked}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              onKeyDown={showNoteDictation ? handleDictationShortcut('note') : undefined}
            />
          </div>
        );
      })()}
      {savedImages.length > 0 && <SavedImages images={savedImages} at={item.decidedAt ?? item.ts} sessionId={sessionId} onImageExpand={onImageExpand} />}
      {takesImages && images.length > 0 && session && (
        <DraftImages session={session} images={images} disabled={locked} onRemove={(i) => setImages((current) => current.filter((_, j) => j !== i))} />
      )}
      {!decided && validationError && <div className="callout warn small" role="alert">{validationError}</div>}
      {!decided && emptyQuestion && <div className="muted small" id={`${fieldId}-response-hint`}>{takesImages ? 'Choose an option, type an answer, add context or attach an image to continue.' : 'Choose an option, type an answer, or add context to continue.'}</div>}
      {!decided && canRespond && (
        <div className="approval-actions">
          {req.options.map((o) => (
            <Button key={o.id} className={`approval-opt opt-${o.kind}`} variant={o.kind === 'allow' ? 'primary' : o.kind === 'allow_session' || o.kind === 'allow_always' ? 'default' : 'ghost'} size="sm" disabled={locked || ((emptyQuestion || readingImages > 0) && o.kind === 'allow')} aria-describedby={emptyQuestion && o.kind === 'allow' ? `${fieldId}-response-hint` : undefined} onClick={() => respond(o.id)} title={o.description}>
              {o.label}
            </Button>
          ))}
          {responseState !== 'idle' && <span className="muted small" role="status">{responseState === 'sending' ? 'Sending response…' : 'Response sent'}</span>}
          {takesImages && (
            <>
              <Button className="approval-attach" variant="ghost" size="sm" icon="plus" disabled={locked} title={`Attach images, or paste or drop them on this card (${ANSWER_IMAGE_FORMATS})`} onClick={() => imageInput.current?.click()}>Attach image</Button>
              <input ref={imageInput} type="file" accept={Object.keys(ANSWER_IMAGE_EXTENSIONS).join(',')} multiple hidden aria-label="Attach images to this answer" onChange={(e) => { void addImages([...(e.target.files ?? [])]); e.target.value = ''; }} />
            </>
          )}
        </div>
      )}
      {!decided && !canRespond && <div className="approval-remote muted small">{historical ? 'Historical request' : 'Decide on your computer'}</div>}
    </div>
  );
}

/** Attached but not sent yet. Mounted only with a picture to show, so other cards never ask for a model catalog. */
function DraftImages({ session, images, disabled, onRemove }: { session: SessionMeta; images: ImageAttachment[]; disabled: boolean; onRemove: (index: number) => void }) {
  const { visionWarning, markVisionCapable } = useVisionWarning(session);
  return (
    <div className="approval-images" role="group" aria-label="Images attached to this answer">
      <ComposerAttachments images={images} files={[]} visionWarning={visionWarning} onMarkVisionCapable={() => void markVisionCapable()} disabled={disabled} onRemoveImage={onRemove} onRemoveFile={() => undefined} />
    </div>
  );
}

function SavedImages({ images, at, sessionId, onImageExpand }: { images: AttachedFile[]; at: number; sessionId: string; onImageExpand: OnImageExpand }) {
  const canRead = useCanInvoke('fs:readImageExternal');
  const label = images.length === 1 ? 'Attached image' : `${images.length} attached images`;
  return (
    <div className="approval-saved-images">
      <div className="approval-note-label">{label}</div>
      {canRead
        ? <ImageStrip images={images.map(({ path, name }) => ({ target: { path, inside: false }, at, name }))} max={images.length} label={label} sessionId={sessionId} showMissing onImageExpand={onImageExpand} />
        : <div className="muted small">{images.map((image) => image.name).join(', ')}</div>}
    </div>
  );
}

function labelFor(req: ApprovalRequest, optionId: string): string {
  return req.options.find((o) => o.id === optionId)?.label ?? optionId;
}

function ChangesPreview({ changes }: { changes: FileChange[] }) {
  const withDiff = changes.filter((c) => c.diff);
  return (
    <div className="approval-changes">
      <div className="approval-files">
        {changes.map((c) => (
          <span key={c.path} className={`file-chip kind-${c.kind}`}>
            {c.kind === 'add' ? '+' : c.kind === 'delete' ? '−' : '~'} {c.path}
          </span>
        ))}
      </div>
      {withDiff.length > 0 && <DiffView diff={withDiff.map((c) => c.diff!).join('\n')} compact />}
    </div>
  );
}
