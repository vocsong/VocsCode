/** App-owned structured questions over Pi's RPC dialog transport, not its TUI-only custom UI. */
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const QUESTION_TOOL = 'ask_user';
export const QUESTION_MARKER = 'VCODE_QUESTION::';
const MAX_TEXT = 10_000;
export const QUESTION_RESPONSE_LIMIT = 50_000;
const MAX_IMAGES = 10;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** The only names the app gives an answer's pictures (src/main/message-files.ts). No name here can leave the folder. */
const IMAGE_FILE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-image\.(png|jpg|gif|webp)$/;
const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export interface QuestionInput {
  question: string;
  header?: string;
  options?: { label: string; description?: string }[];
  allowOther?: boolean;
}
export interface QuestionPayload extends QuestionInput {
  version: 1;
  nonce: string;
  toolCallId: string;
}
export interface QuestionReply {
  cancelled: boolean;
  answer?: string;
  comment?: string;
  /** File names in this session's attachment folder; the bytes never cross the RPC pipe. */
  images?: string[];
}
export interface QuestionImage { type: 'image'; data: string; mimeType: string }
/** Pi's own resizing, so a large screenshot fits what providers accept. Null keeps the original. */
export type PrepareImage = (bytes: Uint8Array, mimeType: string, ctx: QuestionContext) => Promise<{ data: string; mimeType: string } | null>;
export interface QuestionContext {
  hasUI?: boolean;
  model?: { inputLimits?: { images?: { resize?: unknown } } };
  ui?: { select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined> };
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid question payload.');
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error(`Invalid question ${field}.`);
  return value.trim();
}
export function parseQuestionInput(value: unknown): QuestionInput {
  const raw = object(value);
  const result: QuestionInput = { question: text(raw.question, 'text', MAX_TEXT) };
  if (raw.header !== undefined) result.header = text(raw.header, 'header', 200);
  if (raw.allowOther !== undefined && typeof raw.allowOther !== 'boolean') throw new Error('Invalid question allowOther.');
  result.allowOther = raw.allowOther !== false;
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options) || raw.options.length < 1 || raw.options.length > 12) throw new Error('Questions support one to twelve options, or omit options for a typed answer.');
    result.options = raw.options.map((value) => {
      const option = object(value);
      return { label: text(option.label, 'option label', 200), ...(option.description !== undefined ? { description: text(option.description, 'option description', 2_000) } : {}) };
    });
    if (new Set(result.options.map((option) => option.label)).size !== result.options.length) throw new Error('Question option labels must be unique.');
  }
  if (!result.allowOther && !result.options?.length) throw new Error('A question without options must allow a typed answer.');
  return result;
}

export function parseQuestionPayload(raw: string, nonce: string): QuestionPayload {
  if (raw.length > QUESTION_RESPONSE_LIMIT) throw new Error('Question payload is too large.');
  const value = object(JSON.parse(raw));
  if (!nonce || value.version !== 1 || value.nonce !== nonce) throw new Error('Question belongs to another Pi runtime.');
  return { ...parseQuestionInput(value), version: 1, nonce, toolCallId: text(value.toolCallId, 'tool id', 200) };
}

function imageNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_IMAGES || !value.every((name): name is string => typeof name === 'string' && IMAGE_FILE.test(name))) {
    throw new Error('The app returned invalid question images.');
  }
  return value;
}

async function readImage(name: string, ctx: QuestionContext, prepare: PrepareImage | undefined): Promise<QuestionImage> {
  const folder = process.env.VOCS_CODE_ATTACHMENTS_DIR;
  if (!folder) throw new Error('No attachment folder.');
  const file = path.join(folder, name);
  const stat = await fs.lstat(file);
  if (!stat.isFile() || !stat.size || stat.size > MAX_IMAGE_BYTES) throw new Error('Not a usable image file.');
  const bytes = await fs.readFile(file);
  const mimeType = IMAGE_TYPES[path.extname(name).slice(1)]!;
  const prepared = await prepare?.(bytes, mimeType, ctx).catch(() => null);
  return { type: 'image', data: prepared?.data ?? bytes.toString('base64'), mimeType: prepared?.mimeType ?? mimeType };
}

export function createQuestionTool(prepareImage?: PrepareImage) {
  return {
    name: QUESTION_TOOL,
    label: 'Ask user',
    description: 'Ask for a needed decision or clarification. The user can choose, type an alternative, add context, attach images or skip.',
    promptSnippet: 'Ask one question with optional choices and context',
    promptGuidelines: [
      'If you need input to proceed safely, use ask_user rather than prose alone. Otherwise proceed. Ask one question at a time and wait for the answer.',
      'For ask_user, label options clearly and describe tradeoffs. Never invent an answer if skipped or unavailable.',
      'ask_user grants no tool permissions. Never bypass or replace Vocs Code approval cards.',
    ],
    executionMode: 'sequential' as const,
    parameters: {
      type: 'object', required: ['question'], additionalProperties: false,
      properties: {
        question: { type: 'string', minLength: 1, maxLength: MAX_TEXT, description: 'One question.' },
        header: { type: 'string', minLength: 1, maxLength: 200, description: 'Short topic.' },
        options: {
          type: 'array', minItems: 1, maxItems: 12, description: 'Suggested choices; omit for a typed answer.',
          items: {
            type: 'object', required: ['label'], additionalProperties: false,
            properties: {
              label: { type: 'string', minLength: 1, maxLength: 200 },
              description: { type: 'string', minLength: 1, maxLength: 2_000, description: 'Visible explanation or tradeoff, not a tooltip.' },
            },
          },
        },
        allowOther: { type: 'boolean', description: 'Allow typed alternatives (default true).' },
      },
    },
    async execute(toolCallId: string, params: QuestionInput, signal: AbortSignal | undefined, _onUpdate: unknown, ctx: QuestionContext) {
      const question = parseQuestionInput(params);
      const nonce = process.env.VOCS_CODE_PI_NONCE;
      if (!nonce || !ctx.hasUI || typeof ctx.ui?.select !== 'function') throw new Error('The Vocs Code question UI is unavailable; no user answer was obtained.');
      if (signal?.aborted) throw new Error('Question was interrupted before it could be asked.');
      const payload: QuestionPayload = { ...question, version: 1, nonce, toolCallId };
      const raw = await ctx.ui.select(QUESTION_MARKER + JSON.stringify(payload), question.options?.map((option) => option.label) ?? ['Answer'], { signal });
      let reply: QuestionReply = { cancelled: true };
      if (!signal?.aborted && raw !== undefined) {
        if (typeof raw !== 'string' || raw.length > QUESTION_RESPONSE_LIMIT) throw new Error('The app returned an invalid question response.');
        const value = object(JSON.parse(raw));
        if (typeof value.cancelled !== 'boolean') throw new Error('The app returned an invalid question outcome.');
        reply = {
          cancelled: value.cancelled,
          ...(!value.cancelled && value.answer !== undefined ? { answer: text(value.answer, 'answer', QUESTION_RESPONSE_LIMIT) } : {}),
          ...(value.comment !== undefined ? { comment: text(value.comment, 'comment', QUESTION_RESPONSE_LIMIT) } : {}),
          ...(!value.cancelled && value.images !== undefined ? { images: imageNames(value.images) } : {}),
        };
        if (!reply.cancelled && !reply.answer && !reply.comment && !reply.images?.length) throw new Error('The app returned no user answer.');
        if (!reply.cancelled && !question.allowOther && reply.answer && !question.options?.some((option) => option.label === reply.answer)) throw new Error('The app returned an answer outside the offered options.');
      }
      const { images: names = [], ...answer } = reply;
      const read = await Promise.allSettled(names.map((name) => readImage(name, ctx, prepareImage)));
      const images = read.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
      const lost = names.length - images.length;
      const details = { question: question.question, ...answer, ...(names.length ? { attachedImages: images.length } : {}) };
      const notes = [
        ...(reply.cancelled ? ['No answer was provided. Do not infer a choice from this cancellation.'] : []),
        ...(images.length ? [`The user attached ${images.length === 1 ? 'the image' : `the ${images.length} images`} that ${images.length === 1 ? 'follows' : 'follow'} as part of this answer.`] : []),
        // The rest of the answer still counts, so say what is missing instead of failing the call.
        ...(lost ? [`${lost} attached image(s) could not be read. Tell the user and ask for them again if you need them.`] : []),
      ];
      const content: [{ type: 'text'; text: string }, ...QuestionImage[]] = [{ type: 'text', text: [JSON.stringify(details, null, 2), ...notes].join('\n') }, ...images];
      return { content, details };
    },
  };
}
