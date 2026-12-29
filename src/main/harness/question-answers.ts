import type { AttachedFile } from '../../shared/types';

/** Model-facing context only: persisted answers stay the user's raw selected or typed values. */
export function questionAnswerWithNote(answer: string | undefined, note: string | undefined, images?: string): string | undefined {
  const context = note?.trim();
  if (!context && !images) return answer;
  return [
    answer || (images && !context ? 'Nothing selected or typed; the answer is in the attached images.' : 'No answer selected.'),
    ...(context ? [`Additional context: ${context}`] : []),
    ...(images ? [images] : [])
  ].join('\n\n');
}

/** For a reply that can only carry text: where the pictures are and the tool that shows them. */
export function readableImages(images: readonly AttachedFile[] | undefined, tool: string): string | undefined {
  if (!images?.length) return undefined;
  return `The user attached ${images.length === 1 ? 'an image' : `${images.length} images`} to this answer. Open ${images.length === 1 ? 'it' : 'each one'} with the ${tool} tool before you continue:\n${images.map((image) => `- ${image.path}`).join('\n')}`;
}
