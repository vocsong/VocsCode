/** Desktop-only hydration of inert transcript image placeholders; never changes cached HTML. */
import { useLayoutEffect, useRef } from 'react';
import { fitsRetained, readLocalImage, reduceImage, resolveImageLink, type LocalImageTarget } from './local-images';
import type { LightboxImage } from './components/ImageLightbox';

// Keep failures too: a growing stream must not repeatedly read the same oversized file.
const MAX_IMAGES = 8;
const MAX_DATA_CHARS = 8 * 1024 * 1024;
/** Sources above this are shown as a copy sized for the message column; the viewer reads the original. */
const REDUCE_ABOVE_CHARS = 1024 * 1024;
const DISPLAY_PIXELS = 1600;
/** Redrawing these would freeze an animation or rasterize a vector. */
const KEEP_AS_IS = /^data:image\/(?:gif|webp|svg\+xml);/;

type Unavailable = 'unsupported' | 'missing' | 'refused' | 'large' | 'limit';
const REASON: Record<Unavailable, string> = {
  unsupported: 'only image files on this computer can be shown',
  missing: 'the file is missing or is not a readable image',
  refused: 'the file is over 20 MB',
  large: 'the file is too large to show here',
  limit: 'too many or too large images in one message'
};
type Hydrated = { src: string; reduced: boolean } | { src: null; reason: Unavailable };

async function displayCopy(src: string): Promise<{ src: string; reduced: boolean } | null> {
  const copy = src.length > REDUCE_ABOVE_CHARS && !KEEP_AS_IS.test(src) ? await reduceImage(src, DISPLAY_PIXELS) : null;
  if (copy && copy.length < src.length) return { src: copy, reduced: true };
  return fitsRetained(src) ? { src, reduced: false } : null;
}

type ImageScope = {
  cache: Map<string, Promise<Hydrated>>;
  retryAt: Map<string, number>;
  chars: number;
  active: boolean;
  generation: number;
  queue: Promise<void>;
};

function createScope(): ImageScope {
  return { cache: new Map(), retryAt: new Map(), chars: 0, active: true, generation: 0, queue: Promise.resolve() };
}

export function useMarkdownImages(html: string, messageId: string, sessionId: string, cwd: string | undefined, onImageExpand: (images: LightboxImage[], index: number) => void) {
  const root = useRef<HTMLDivElement>(null);
  const scopeRef = useRef<ImageScope | null>(null);
  useLayoutEffect(() => {
    const scope = createScope();
    scopeRef.current = scope;
    return () => {
      scope.active = false;
      scope.generation++;
      scope.chars = 0;
      scope.cache.clear();
    };
  }, [messageId, sessionId, cwd]);
  useLayoutEffect(() => {
    const body = root.current;
    const scope = scopeRef.current;
    if (!body || !cwd || !scope) return;
    let live = true;
    const originals = new WeakMap<HTMLImageElement, LocalImageTarget>();
    for (const placeholder of body.querySelectorAll<HTMLElement>('[data-local-image]')) {
      const alt = placeholder.getAttribute('data-image-alt') || 'Image';
      const unavailable = (reason: Unavailable, path?: string) => {
        placeholder.textContent = `${alt} (image unavailable)`;
        const why = document.createElement('span');
        why.className = 'md-image-why';
        why.textContent = ` — ${REASON[reason]}`;
        placeholder.append(why);
        // The picture exists, it is only too much to load unasked: the usual file link opens it.
        if (path && (reason === 'refused' || reason === 'large' || reason === 'limit') && !placeholder.closest('a')) {
          const open = document.createElement('a');
          open.className = 'file-ref';
          open.setAttribute('role', 'link');
          open.tabIndex = 0;
          open.dataset.file = path;
          open.title = `Preview ${path}`;
          open.textContent = 'Open';
          placeholder.append(' ', open);
        }
      };
      unavailable('unsupported');
      const raw = placeholder.getAttribute('data-local-image') ?? '';
      // A remote picture is not fetched (that would leak the page view to its host); the name
      // becomes a link that opens it in the browser instead of a line of dead text.
      if (/^https?:\/\//i.test(raw.trim())) {
        const url = raw.trim();
        // `[![alt](img)](target)` already wraps this placeholder in an anchor; nesting another is
        // invalid DOM and would open the image instead of the author's target.
        if (!placeholder.closest('a')) {
          const link = document.createElement('a');
          // A real href so the transcript labels it like any other web link and the shared click
          // handler opens it; the page still never fetches the picture itself.
          link.href = url;
          link.target = '_blank';
          link.rel = 'noreferrer';
          link.className = 'file-ref';
          link.textContent = alt;
          link.title = 'Open image in the browser';
          placeholder.replaceChildren(link);
        }
        continue;
      }
      const target = resolveImageLink(cwd, raw);
      if (!target) continue;
      const key = target.path;
      // A remount during backoff must not pin the fallback for the rest of a stream.
      const retryAt = scope.retryAt.get(key);
      if (retryAt && retryAt <= Date.now()) {
        scope.cache.delete(key);
        scope.retryAt.delete(key);
      }
      let pending = scope.cache.get(key);
      if (!pending) {
        if (scope.cache.size >= MAX_IMAGES) { unavailable('limit', key); continue; }
        // Serialize reads so a message cannot have eight large IPC responses in flight.
        // React can replay a mount; a revived scope must not revive its retired queue entries.
        const generation = scope.generation;
        pending = scope.queue.then(async (): Promise<Hydrated> => {
          if (!scope.active || scope.generation !== generation) return { src: null, reason: 'missing' };
          if (scope.chars >= MAX_DATA_CHARS) return { src: null, reason: 'limit' };
          const read = await readLocalImage(sessionId, target, messageId);
          if (read.src === null && read.retryAt) scope.retryAt.set(key, read.retryAt);
          if (read.src === null || !scope.active || scope.generation !== generation) return { src: null, reason: read.src === null ? read.reason : 'missing' };
          const shown = await displayCopy(read.src);
          if (!scope.active || scope.generation !== generation) return { src: null, reason: 'missing' };
          if (!shown) return { src: null, reason: 'large' };
          if (scope.chars + shown.src.length > MAX_DATA_CHARS) return { src: null, reason: 'limit' };
          scope.chars += shown.src.length;
          return shown;
        });
        scope.cache.set(key, pending);
        scope.queue = pending.then(() => undefined);
      }
      placeholder.textContent = `${alt} (Loading image…)`;
      void pending.then((result) => {
        if (!live || !scope.active || root.current !== body || !body.contains(placeholder)) return;
        if (result.src === null) { unavailable(result.reason, key); return; }
        const image = document.createElement('img');
        image.alt = alt;
        image.style.maxWidth = '100%';
        image.style.height = 'auto';
        image.onerror = () => {
          if (!live || !scope.active) return;
          scope.cache.set(key, Promise.resolve({ src: null, reason: 'missing' }));
          unavailable('missing');
        };
        image.src = result.src;
        if (result.reduced) originals.set(image, target);
        image.draggable = false;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'msg-image-btn';
        button.dataset.linkKind = 'image-preview';
        button.setAttribute('aria-label', `Preview ${alt}`);
        button.title = 'View full image';
        button.onclick = (event) => {
          // A screenshot can itself be a link; previewing must not activate its parent.
          event.preventDefault();
          event.stopPropagation();
          if (!live || !scope.active) return;
          // Read the current DOM order, not async completion order or an older streaming prefix.
          const images = Array.from(body.querySelectorAll<HTMLImageElement>('[data-local-image] .msg-image-btn img'));
          const index = images.indexOf(image);
          if (index < 0) return;
          // Zooming a reduced copy would only magnify its blur, so the viewer reads the original.
          onImageExpand(images.map((img) => {
            const full = originals.get(img);
            return { src: img.src, name: img.alt, ...(full ? { original: async () => (await readLocalImage(sessionId, full)).src } : {}) };
          }), index);
        };
        button.onkeydown = (event) => {
          // Keep native button activation, but bypass delegated file-link keyboard handlers.
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
        };
        button.append(image);
        placeholder.replaceChildren(button);
        // Side by side, the pictures need their names to be told apart.
        if (placeholder.parentElement?.classList.contains('md-gallery')) {
          const caption = document.createElement('span');
          caption.className = 'md-image-caption';
          caption.textContent = alt;
          placeholder.append(caption);
        }
      });
    }
    return () => { live = false; };
  }, [html, messageId, sessionId, cwd, onImageExpand]);
  return root;
}
