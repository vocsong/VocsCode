/**
 * Resolving and reading local pictures for the transcript: images a reply links and images a tool
 * call opened share one path policy and one validated read, so neither can reach a file the other
 * would refuse.
 */
import { imageMimeType, type WorkspaceImage } from '../../shared/image-files';
import { invoke } from './api';
import { workspaceRelativePath } from './file-refs';

/** What one picture may keep in memory while it is on screen. Larger files are shown reduced. */
export const RETAINED_MAX_BYTES = 4 * 1024 * 1024;

/** `inside` paths are workspace-relative and read through the session; others are absolute. */
export interface LocalImageTarget {
  path: string;
  inside: boolean;
}

export type LocalImageRead =
  | { src: string; modifiedAt?: number }
  | { src: null; reason: 'missing' | 'refused'; retryAt?: number };

/** A plain filesystem path, as a tool call reports it. Network, device and URL forms are refused. */
export function resolveLocalImage(cwd: string, raw: string): LocalImageTarget | null {
  const path = raw.trim();
  if (!path || path.length > 4096 || /[\x00-\x1f\x7f%?#]/.test(path) || /^[\\/]{2}/.test(path)) return null;
  // Only a drive prefix may contain a colon; URL/custom schemes and drive-relative paths fail.
  if ((/^[a-z]:[\\/]/i.test(path) ? path.slice(2) : path).includes(':')) return null;
  const relative = workspaceRelativePath(cwd, path.replace(/\\/g, '/'));
  if (relative) return imageMimeType(relative) ? { path: relative, inside: true } : null;
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(path)) return null;
  return imageMimeType(path) ? { path, inside: false } : null;
}

/** The target of a Markdown image: percent-encoded, and possibly a `file:` URI for this computer. */
export function resolveImageLink(cwd: string, href: string): LocalImageTarget | null {
  let target = href.trim();
  const uri = /^file:(?:\/\/(?:localhost)?)?(\/(?!\/).*)$/i.exec(target)?.[1];
  // `file:///G:/a.png` names the drive path without its leading slash.
  if (uri) target = uri.replace(/^\/(?=[A-Za-z](?::|%3A)(?:[\\/]|%5C|%2F))/i, '');
  try {
    return resolveLocalImage(cwd, decodeURIComponent(target));
  } catch {
    return null;
  }
}

function dataSource(image: WorkspaceImage, path: string): string | null {
  if (image.mimeType !== imageMimeType(path) || !Number.isFinite(image.size) || image.size <= 0) return null;
  if (!image.data || image.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) return null;
  return `data:${image.mimeType};base64,${image.data}`;
}

// Transcript rows remount as the reader navigates. Remember only external ENOENTs,
// never bytes; a new message/tool touch or an explicit original read bypasses the delay.
const retryAfter = new Map<string, number>();
const MAX_MISSES = 512;
const RETRY_MS = 60_000;

/** Omit previewEvent for an on-demand read of the original. */
export async function readLocalImage(sessionId: string, { path, inside }: LocalImageTarget, previewEvent?: string | number): Promise<LocalImageRead> {
  const key = !inside && previewEvent !== undefined ? JSON.stringify([sessionId, previewEvent, path]) : undefined;
  const until = key ? retryAfter.get(key) : undefined;
  if (until && until > Date.now()) return { src: null, reason: 'missing', retryAt: until };
  if (key) retryAfter.delete(key);
  try {
    const image = inside
      ? await invoke('fs:readImage', { sessionId, path })
      : await invoke('fs:readImageExternal', { path });
    if (!image) return { src: null, reason: 'missing' };
    if (image.tooLarge) return { src: null, reason: 'refused' };
    const src = dataSource(image, path);
    return src ? { src, modifiedAt: image.modifiedAt } : { src: null, reason: 'missing' };
  } catch (error) {
    // Electron wraps the main-process error in an invoke failure message.
    if (key && /\bENOENT\b/.test(String(error))) {
      if (retryAfter.size >= MAX_MISSES) {
        const oldest = retryAfter.keys().next().value;
        if (oldest !== undefined) retryAfter.delete(oldest);
      }
      const retryAt = Date.now() + RETRY_MS;
      retryAfter.set(key, retryAt);
      return { src: null, reason: 'missing', retryAt };
    }
    return { src: null, reason: 'missing' };
  }
}

/**
 * A copy at most `maxPixels` on its long side, or null when this picture cannot be redrawn. The
 * transcript keeps these instead of the originals: a day of game screenshots is gigabytes.
 */
export async function reduceImage(src: string, maxPixels: number): Promise<string | null> {
  try {
    const image = new Image();
    image.src = src;
    await image.decode();
    const scale = Math.min(1, maxPixels / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/webp', 0.9);
  } catch {
    return null;
  }
}

/** Whether an unreduced source is small enough to stay in memory. */
export function fitsRetained(src: string): boolean {
  return src.length <= Math.ceil(RETAINED_MAX_BYTES / 3) * 4 + 64;
}
