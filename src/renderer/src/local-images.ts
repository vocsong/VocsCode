/**
 * Resolving and reading local pictures for the transcript: images a reply links and images a tool
 * call opened share one path policy and one validated read, so neither can reach a file the other
 * would refuse.
 */
import { imageMimeType, type WorkspaceImage } from '../../shared/image-files';
import { invoke } from './api';
import { workspaceRelativePath } from './file-refs';

/** Smaller than the manual Files preview's 20 MB cap: these reads happen without a click. */
export const PREVIEW_MAX_BYTES = 8 * 1024 * 1024;

/** `inside` paths are workspace-relative and read through the session; others are absolute. */
export interface LocalImageTarget {
  path: string;
  inside: boolean;
}

export type LocalImageRead =
  | { src: string; modifiedAt?: number }
  | { src: null; reason: 'missing' | 'large' };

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
  if (!image.data || image.data.length > Math.ceil(PREVIEW_MAX_BYTES / 3) * 4 || image.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(image.data)) return null;
  return `data:${image.mimeType};base64,${image.data}`;
}

export async function readLocalImage(sessionId: string, { path, inside }: LocalImageTarget): Promise<LocalImageRead> {
  try {
    const image = inside
      ? await invoke('fs:readImage', { sessionId, path })
      : await invoke('fs:readImageExternal', { path });
    if (!image) return { src: null, reason: 'missing' };
    if (image.tooLarge || image.size > PREVIEW_MAX_BYTES) return { src: null, reason: 'large' };
    const src = dataSource(image, path);
    return src ? { src, modifiedAt: image.modifiedAt } : { src: null, reason: 'missing' };
  } catch {
    return { src: null, reason: 'missing' };
  }
}
