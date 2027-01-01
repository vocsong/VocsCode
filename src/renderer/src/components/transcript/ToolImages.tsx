/**
 * Thumbnails of the pictures an agent opened or wrote during a stretch of work. They stay on screen
 * while the steps are collapsed, so the reader sees what the agent saw without asking for it.
 */
import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { imageMimeType } from '@shared/image-files';
import { useCanInvoke } from '../../capabilities';
import { fitsRetained, readLocalImage, reduceImage, resolveLocalImage, type LocalImageTarget } from '../../local-images';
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
  target: LocalImageTarget;
  /** When the agent last opened or wrote it in this stretch of work. */
  at: number;
  /** What to call it when the file's own name says nothing. */
  name?: string;
}

/** Stands in for a picture the reader steps to before its thumbnail has loaded. */
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

const PATH_KEYS = ['file_path', 'path', 'filePath', 'absolute_path', 'target_file'] as const;

function openedImages(item: ToolItem): string[] {
  if (item.imagePaths) return item.imagePaths.filter((path) => imageMimeType(path));
  if (item.hint !== 'read') return [];
  const input = item.input && typeof item.input === 'object' ? item.input as Record<string, unknown> : {};
  const named = PATH_KEYS.map((key) => input[key]).find((value): value is string => typeof value === 'string');
  const path = named ?? item.summary;
  return path && imageMimeType(path) ? [path] : [];
}

/** Distinct readable pictures in the order they were last touched, oldest first. */
export function toolImages(tools: readonly ToolItem[], cwd: string): ToolImage[] {
  const found = new Map<string, ToolImage>();
  const windows = /^[A-Za-z]:/.test(cwd);
  for (const item of tools) {
    if (item.status !== 'done') continue;
    const written = item.changes?.filter((change) => change.kind !== 'delete').map((change) => change.path) ?? [];
    for (const path of [...openedImages(item), ...written]) {
      const target = resolveLocalImage(cwd, path);
      if (!target) continue;
      // One file has many spellings: relative, absolute, either slash, and any case on Windows.
      const name = target.path.replace(/\\/g, '/');
      const key = windows ? name.toLowerCase() : name;
      found.delete(key);
      found.set(key, { target, at: item.ts + (item.durationMs ?? 0) });
    }
  }
  return [...found.values()];
}

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

type ThumbState = { src: string; changed: boolean } | 'loading' | 'unavailable';

interface LoadedCopy {
  src: string;
  modifiedAt: number | undefined;
}

interface ThumbProps {
  image: ToolImage;
  sessionId: string;
  /** Raised when the file turned out to differ from the copy on screen. */
  refresh: number;
  /** Say that a picture is gone, where nothing else on screen names it. */
  showMissing?: boolean;
  onLoad: (path: string, copy: LoadedCopy | null) => void;
  onOpen: () => void;
}

function Thumb({ image, sessionId, refresh, showMissing, onLoad, onOpen }: ThumbProps) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<ThumbState>('loading');
  const { path, inside } = image.target;
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let live = true;
    const load = async () => {
      const read = await readLocalImage(sessionId, { path, inside }, image.at);
      if (!live) return;
      const src = read.src === null ? null : await reduceImage(read.src, THUMB_PIXELS) ?? (fitsRetained(read.src) ? read.src : null);
      if (!live) return;
      if (src === null || read.src === null) {
        onLoad(path, null);
        setState('unavailable');
        return;
      }
      onLoad(path, { src, modifiedAt: read.modifiedAt });
      setState({ src, changed: (read.modifiedAt ?? 0) > image.at + CHANGED_AFTER_MS });
    };
    // Opening a long session must not read every picture in it: wait until the strip is near.
    // The margin only counts around the observer's own root, so that has to be the scrolling list.
    if (typeof IntersectionObserver === 'undefined') {
      void load();
      return () => { live = false; };
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void load();
    }, { root: el.closest('.transcript'), rootMargin: '400px' });
    observer.observe(el);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [sessionId, path, inside, image.at, refresh, onLoad]);
  // The step that named it is still listed; a deleted or oversized file needs no empty frame.
  const name = image.name ?? baseName(path);
  if (state === 'unavailable') return showMissing ? <span className="tool-image-name" title={path}>{name} · no longer available</span> : null;
  return (
    <div className="tool-image" ref={box}>
      {state === 'loading' ? <div className="tool-image-loading" aria-hidden /> : (
        <button type="button" className="msg-image-btn" aria-label={`Preview ${name}`} title={state.changed ? `${path}\nThe file changed after this step; this is the newer version.` : path} onClick={onOpen}>
          <img src={state.src} alt={name} draggable={false} onError={() => { onLoad(path, null); setState('unavailable'); }} />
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
  const all = cwd && canRead ? toolImages(tools, cwd) : [];
  return <ImageStrip images={all} max={MAX_TOOL_IMAGES} label="Images from these steps" sessionId={sessionId} onImageExpand={onImageExpand} />;
}

/** Thumbnails that open in the viewer, the newest `max` of them. */
export function ImageStrip({ images: all, max, label, sessionId, showMissing, onImageExpand }: { images: readonly ToolImage[]; max: number; label: string; sessionId: string; showMissing?: boolean; onImageExpand: OnImageExpand }) {
  const [refresh, setRefresh] = useState(0);
  /** Null once a picture proved unreadable; absent while it is still loading. */
  const copies = useRef(new Map<string, LoadedCopy | null>());
  const noteCopy = useCallback((path: string, copy: LoadedCopy | null) => { copies.current.set(path, copy); }, []);
  if (!all.length) return null;
  const shown = all.slice(-max);
  const hidden = all.length - shown.length;
  // The strip holds small copies: the viewer opens on them and reads each original as it is shown.
  const open = (clicked: LocalImageTarget) => {
    const images = shown.flatMap(({ target, name }) => {
      const copy = copies.current.get(target.path);
      if (copy === null) return [];
      const original = async () => {
        const read = await readLocalImage(sessionId, target);
        if (copy && read.src !== null && read.modifiedAt !== copy.modifiedAt) setRefresh((n) => n + 1);
        return read.src;
      };
      return [{ target, src: copy?.src ?? BLANK, pending: !copy, name: name ?? baseName(target.path), original }];
    });
    const index = images.findIndex((candidate) => candidate.target === clicked);
    if (index >= 0) onImageExpand(images.map(({ target: _target, ...image }) => image), index);
  };
  return (
    <div className="tool-images" role="group" aria-label={label}>
      {shown.map((image) => (
        // Opening a file again starts over, so one that was missing the first time can appear.
        <Thumb key={`${image.target.path}:${image.at}`} image={image} sessionId={sessionId} refresh={refresh} showMissing={showMissing} onLoad={noteCopy} onOpen={() => open(image.target)} />
      ))}
      {hidden > 0 && <span className="tool-images-more">+{hidden} earlier</span>}
    </div>
  );
}
