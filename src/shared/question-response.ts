/** Model-facing Pi question envelope and validation, shared with the UI before an answer is final. */
import type { ApprovalDecision, ApprovalRequest, ApprovalResponse } from './types';

/** What every provider behind the app can read as a picture, with the file extension each is kept under. */
export const ANSWER_IMAGE_EXTENSIONS: Readonly<Record<string, string>> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
export const ANSWER_IMAGE_FORMATS = 'PNG, JPEG, GIF or WebP';
/** The message attachment limit: both are kept by the same store. */
export const MAX_ANSWER_IMAGES = 10;
/** Upper bound on one file reference (a uuid, a suffix and JSON punctuation) in the Pi envelope. */
const IMAGE_REFERENCE_LENGTH = 64;

/** One set of pictures per card, so a single secret question keeps them off the whole card. */
export function answerAcceptsImages(request: Pick<ApprovalRequest, 'kind' | 'questions' | 'acceptsImages'>): boolean {
  return request.kind === 'question' && request.acceptsImages === true && !request.questions?.some((question) => question.secret);
}

export function questionResponse(decision: ApprovalDecision | ApprovalResponse, questionId: string) {
  const comment = decision.note?.trim();
  const accepted = decision.optionId === 'allow';
  const answer = accepted ? decision.answers?.[questionId]?.trim() : undefined;
  return {
    cancelled: !accepted || (!answer && !comment && !decision.images?.length),
    ...(answer ? { answer } : {}),
    ...(comment ? { comment } : {}),
  };
}

export function isAccepted(request: Pick<ApprovalRequest, 'options'>, decision: { optionId: string }): boolean {
  return request.options.find((option) => option.id === decision.optionId)?.kind.startsWith('allow') ?? false;
}

export function validateQuestionResponse(request: Pick<ApprovalRequest, 'kind' | 'options' | 'questions' | 'maxQuestionResponseLength' | 'acceptsImages'>, decision: ApprovalResponse): void {
  // Permission cards and unbounded answers have nothing to check, unless they came with images.
  if (request.maxQuestionResponseLength === undefined && !decision.images?.length) return;
  const accepted = isAccepted(request, decision);
  const images = accepted ? decision.images?.length ?? 0 : 0;
  if (images && !answerAcceptsImages(request)) throw new Error('This question cannot take images. Remove them and try again.');
  if (request.maxQuestionResponseLength === undefined) return;
  const response = questionResponse({ ...decision, optionId: accepted ? 'allow' : 'deny' }, request.questions?.[0]?.id ?? 'answer');
  if (accepted && response.cancelled) throw new Error('Choose an option, type an answer, or add context before submitting.');
  if (JSON.stringify(response).length + images * IMAGE_REFERENCE_LENGTH > request.maxQuestionResponseLength) {
    throw new Error(`The answer and context exceed the ${request.maxQuestionResponseLength.toLocaleString()}-character response limit. Shorten them and try again.`);
  }
}
