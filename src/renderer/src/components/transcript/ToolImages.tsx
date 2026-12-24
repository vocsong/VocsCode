/**
 * Thumbnails of the pictures an agent opened or wrote during a stretch of work. They stay on screen
 * while the steps are collapsed, so the reader sees what the agent saw without asking for it.
 */
import { useContext, useEffect, useRef, useState } from 'react';
import { imageMimeType } from '../../../../shared/image-files';
import { useCanInvoke } from '../../capabilities';
import { readLocalImage, resolveLocalImage, type LocalImageTarget } from '../../local-images';
import { useStore } from '../../store';
import type { ToolItem } from './grouping';
import { TranscriptSessionContext, type OnImageExpand } from './shared';

/** A long run can open dozens of sprites; the newest few are the ones worth a glance. */
export const MAX_TOOL_IMAGES = 6;
/** Twice the strip's height, so a thumbnail stays sharp on a dense display. */
const THUMB_PIXELS = 320;
/** Filesystem and host clocks round differently; a real rewrite is later than this. */
const CHANGED_AFTER_MS = 2000;

export interface ToolImage {
  path: string;
  /** When the agent last opened or wrote it in this stretch of work. */
  at: number;
}

const PATH_KEYS = ['file_path', 'path', 'filePath', 'absolute_path', 'target_file'] as const;

function openedImages(item: ToolItem): string[] {
  if (item.imagePaths) return item.imagePaths.filter((path) => imageMimeType(path));
  if (item.hint !== 'read') return [];
  const input = item.input && typeof item.input === 'object' ? item.input as Record<string, unknown> : {};
  const named = PATH_KEYS.map((key) => input[key]).find((value): value is string => typeof value === 'string');
  const path = named ?? item.summary;
  return path && imageMimeType(path) ? [path] : [];
}

/** Distinct pictures in the order they were last touched, oldest first. */
export function toolImages(tools: readonly ToolItem[]): ToolImage[] {
  const found = new Map<string, ToolImage>();
  for (const item of tools) {
    if (item.status !== 'done') continue;
    const written = item.changes?.filter((change) => change.kind !== 'delete' && imageMimeType(change.path)).map((change) => change.path) ?? [];
    for (const path of [...openedImages(item), ...written]) {
      const key = path.replace(/\\/g, '/');
      found.delete(key);
      found.set(key, { path, at: item.ts + (item.durationMs ?? 0) });
    }
  }
  return [...found.values()];
}

/** Keeps a thumbnail-sized copy instead of megabytes of source per picture for the whole session. */
async function shrink(src: string): Promise<string> {
  try {
    const image = new Image();
    image.src = src;
    await image.decode();
    const scale = Math.min(1, THUMB_PIXELS / Math.max(image.naturalWidth, image.naturalHeight));
    if (!(scale < 1)) return src;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) return src;
    context.imageSmoothingQuality = 'high';
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/webp', 0.85);
  } catch {
    return src;
  }
}

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

type ThumbState = { src: string; changed: boolean } | 'loading' | 'unavailable';

function Thumb({ image, target, sessionId, onOpen }: { image: ToolImage; target: LocalImageTarget; sessionId: string; onOpen: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<ThumbState>('loading');
  const { path, inside } = target;
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let live = true;
    const load = async () => {
      const read = await readLocalImage(sessionId, { path, inside });
      const src = read.src === null ? null : await shrink(read.src);
      if (!live) return;
      setState(src === null || read.src === null ? 'unavailable' : { src, changed: (read.modifiedAt ?? 0) > image.at + CHANGED_AFTER_MS });
    };
    // Opening a long session must not read every picture in it: wait until the strip is near.
    if (typeof IntersectionObserver === 'undefined') {
      void load();
      return () => { live = false; };
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void load();
    }, { rootMargin: '400px' });
    observer.observe(el);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [sessionId, path, inside, image.at]);
  // The step that named it is still listed; a deleted or oversized file needs no empty frame.
  if (state === 'unavailable') return null;
  const name = baseName(path);
  return (
    <div className="tool-image" ref={box}>
      {state === 'loading' ? <div className="tool-image-loading" aria-hidden /> : (
        <button type="button" className="msg-image-btn" aria-label={`Preview ${name}`} title={state.changed ? `${path}\nThe file changed after this step; this is the newer version.` : path} onClick={onOpen}>
          <img src={state.src} alt={name} draggable={false} onError={() => setState('unavailable')} />
        </button>
      )}
      <span className="tool-image-name" title={path}>{name}{state !== 'loading' && state.changed ? ' · newer version' : ''}</span>
    </div>
  );
}

export function ToolImages({ tools, sessionId, onImageExpand }: { tools: readonly ToolItem[]; sessionId: string; onImageExpand: OnImageExpand }) {
  const ctx = useContext(TranscriptSessionContext);
  const storeCwd = useStore((s) => ctx ? undefined : s.sessions.find((candidate) => candidate.id === sessionId)?.cwd);
  const cwd = ctx?.cwd ?? storeCwd;
  const canRead = useCanInvoke('fs:readImage');
  if (!cwd || !canRead) return null;
  const all = toolImages(tools).flatMap((image) => {
    const target = resolveLocalImage(cwd, image.path);
    return target ? [{ image, target }] : [];
  });
  if (!all.length) return null;
  const shown = all.slice(-MAX_TOOL_IMAGES);
  const hidden = all.length - shown.length;
  // The strip holds small copies, so the viewer reads the originals when it is asked for.
  const open = async (clicked: LocalImageTarget) => {
    const full = await Promise.all(shown.map(async ({ target }) => ({ target, read: await readLocalImage(sessionId, target) })));
    const images = full.flatMap(({ target, read }) => read.src === null ? [] : [{ target, src: read.src, name: baseName(target.path) }]);
    const index = images.findIndex((candidate) => candidate.target === clicked);
    if (index < 0) {
      useStore.getState().toast('That image is no longer available', 'error');
      return;
    }
    onImageExpand(images.map(({ src, name }) => ({ src, name })), index);
  };
  return (
    <div className="tool-images" role="group" aria-label="Images from these steps">
      {shown.map(({ image, target }) => (
        <Thumb key={target.path} image={image} target={target} sessionId={sessionId} onOpen={() => void open(target)} />
      ))}
      {hidden > 0 && <span className="tool-images-more">+{hidden} earlier</span>}
    </div>
  );
}
