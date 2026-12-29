import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ANSWER_IMAGE_EXTENSIONS, ANSWER_IMAGE_FORMATS, MAX_ANSWER_IMAGES } from '../shared/question-response';
import type { AttachedFile, FileAttachment, ImageAttachment } from '../shared/types';

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 30 * 1024 * 1024;

export const attachmentsDir = (sessionDir: string): string => path.join(sessionDir, 'attachments');

/** Store uploads outside the checkout (and therefore outside git), but in the session lifetime. */
export async function retainMessageFiles(sessionDir: string, files: FileAttachment[] = []): Promise<AttachedFile[]> {
  if (files.length > 10) throw new Error('Attach at most 10 files per message.');
  const validated = files.map((file) => {
    if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 255 ||
        typeof file.mimeType !== 'string' || file.mimeType.length > 200 ||
        typeof file.data !== 'string' || file.data.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 + 4 ||
        file.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(file.data)) {
      throw new Error('Invalid file attachment.');
    }
    const bytes = Buffer.from(file.data, 'base64');
    if (!bytes.length || bytes.length > MAX_FILE_BYTES || bytes.toString('base64') !== file.data) throw new Error('Invalid or oversized file attachment.');
    // Never use an upload name to form a filesystem path or let control characters into prompts.
    const name = file.name.replace(/[\\/\x00-\x1f\x7f]/g, '_').trim();
    if (!name) throw new Error('Invalid file name.');
    return { bytes, name, mimeType: file.mimeType };
  });
  if (validated.reduce((n, file) => n + file.bytes.length, 0) > MAX_TOTAL_BYTES) throw new Error('Attachments exceed 30 MB per message.');
  if (!validated.length) return [];
  const dir = attachmentsDir(sessionDir);
  await fs.mkdir(dir, { recursive: true });
  const written: string[] = [];
  try {
    const result: AttachedFile[] = [];
    for (const file of validated) {
      const destination = path.join(dir, `${randomUUID()}-${file.name}`);
      await fs.writeFile(destination, file.bytes, { flag: 'wx' });
      written.push(destination);
      result.push({ name: file.name, mimeType: file.mimeType, path: destination });
    }
    return result;
  } catch (error) {
    await Promise.all(written.map((file) => fs.rm(file, { force: true })));
    throw error;
  }
}

/** The type the bytes really are. A screenshot renamed to another extension is common, and providers refuse the mismatch. */
function imageTypeOf(data: string): string | undefined {
  const head = Buffer.from(data.slice(0, 24), 'base64').toString('latin1');
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (/^GIF8[79]a/.test(head)) return 'image/gif';
  return head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP' ? 'image/webp' : undefined;
}

/**
 * Pictures answering a question, stored beside message attachments. The file on disk gets a plain
 * generated name, because an agent's tool looks it up by that name; the user's own name is for display.
 */
export async function retainAnswerImages(sessionDir: string, images: ImageAttachment[]): Promise<AttachedFile[]> {
  if (!Array.isArray(images)) throw new Error('Invalid image attachment.');
  if (images.length > MAX_ANSWER_IMAGES) throw new Error(`Attach at most ${MAX_ANSWER_IMAGES} images to an answer.`);
  const typed = images.map((image) => {
    const mimeType = image && typeof image.data === 'string' ? imageTypeOf(image.data) : undefined;
    if (!mimeType) throw new Error(`Only ${ANSWER_IMAGE_FORMATS} images can be attached to an answer.`);
    return { mimeType, data: image.data, name: `image.${ANSWER_IMAGE_EXTENSIONS[mimeType]}` };
  });
  const files = await retainMessageFiles(sessionDir, typed);
  return files.map((file, i) => {
    const given = images[i]?.name;
    const name = typeof given === 'string' ? given.replace(/[\\/\x00-\x1f\x7f]/g, '_').trim().slice(0, 255) : '';
    return { ...file, name: name || file.name };
  });
}

export function removeFiles(files: readonly AttachedFile[]): Promise<unknown> {
  return Promise.all(files.map((file) => fs.rm(file.path, { force: true })));
}

export function promptWithFiles(text: string, files: AttachedFile[]): string {
  if (!files.length) return text;
  return `${text}${text ? '\n\n' : ''}Attached files (read locally):\n${files.map((file) => `- ${JSON.stringify(file.name)}: ${JSON.stringify(file.path)}`).join('\n')}`;
}
