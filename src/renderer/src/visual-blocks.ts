/**
 * Rich visual blocks in rendered Markdown, beside the Mermaid diagrams in `mermaid-diagrams.ts`:
 *
 * - ```chart — a small JSON spec drawn as a themed SVG chart (`chart-svg.ts`).
 * - ```html-preview — static HTML and CSS shown live in a sandboxed frame. Plain ```html stays a code
 *   sample: an agent showing markup is not asking for it to be rendered.
 *
 * Every drawn visual (Mermaid included) becomes a visual card: a labelled bar, a Code toggle that
 * keeps the source in the DOM for Copy and Find, and Expand, which opens a copy in a modal dialog.
 *
 * The preview frame is `sandbox="allow-same-origin"` without `allow-scripts`, so nothing in it can
 * run, submit or navigate the app; same-origin only lets this module measure its height and route
 * link clicks. Its own CSP (`default-src 'none'`) stops any request leaving it, on top of the app's
 * CSP that an `about:srcdoc` document inherits. The markup is sanitized before it is framed.
 */
import { resizeObserver } from './resize-observer';
import DOMPurify from 'dompurify';
import { renderChart } from './chart-svg';

type Kind = 'chart' | 'preview';
const LABEL: Record<Kind | 'diagram', string> = { diagram: 'Diagram', chart: 'Chart', preview: 'Preview' };
const UNDRAWN = '.codeblock:not([data-visual]) > pre > code:is(.lang-chart, .lang-html-preview)';
/** Tallest an inline preview grows before it scrolls; Expand shows the rest. */
export const PREVIEW_MAX_HEIGHT = 560;
const PREVIEW_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
/** Theme tokens a preview's CSS may use (`var(--fg)`, `var(--chart-1)`, …). */
const PREVIEW_TOKENS = ['--fg', '--fg-muted', '--fg-faint', '--bg', '--bg-elev', '--bg-sunken', '--border', '--border-strong', '--accent', '--green', '--red', '--amber', '--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5', '--chart-6', '--mono'];

const roots = new Set<() => void>();
let themeObserver: MutationObserver | undefined;
/**
 * The link opener a preview frame routes to, looked up per click. The frame outlives a handler
 * install (handlers are reinstalled on the same root when the session changes), so its listener
 * must reach the current install's opener, and none once that install is disposed. The binding
 * names its install, so disposing an older install never clears a newer one's binding even when
 * both share the same opener function. A frame with no binding is inert: no links, no fitting.
 */
interface Binding {
  open: (url: string) => void;
  install: object;
}
const openers = new WeakMap<HTMLIFrameElement, Binding>();

/** Turns a drawn block into a visual card: labelled bar plus Expand. Idempotent. */
export function markVisual(block: HTMLElement, kind: Kind | 'diagram'): void {
  block.classList.add('codeblock-visual');
  const lang = block.querySelector<HTMLElement>('.codeblock-lang');
  if (lang && lang.dataset.lang === undefined) {
    lang.dataset.lang = lang.textContent ?? '';
    lang.textContent = LABEL[kind];
  }
  if (block.querySelector('[data-visual-expand]')) return;
  const expand = document.createElement('button');
  expand.type = 'button';
  expand.className = 'codeblock-copy codeblock-expand';
  expand.dataset.visualExpand = '';
  expand.textContent = 'Expand';
  expand.title = `Open this ${LABEL[kind].toLowerCase()} in a larger view`;
  const copy = block.querySelector('.codeblock-bar [data-copy]');
  if (copy) copy.before(expand);
  else block.querySelector('.codeblock-bar')?.append(expand);
}

/** Undoes `markVisual`, so a block can be drawn again. */
export function unmarkVisual(block: HTMLElement): void {
  block.classList.remove('codeblock-visual');
  block.querySelector('[data-visual-expand]')?.remove();
  const lang = block.querySelector<HTMLElement>('.codeblock-lang');
  if (lang?.dataset.lang !== undefined) {
    lang.textContent = lang.dataset.lang;
    delete lang.dataset.lang;
  }
}

export interface SanitizedPreview {
  /** `<style>` elements from a full document's head. */
  head: string;
  body: string;
  /** The body's own id, class and style, so a full document's `body.x` / `body#x` selectors match. */
  bodyAttrs: string;
}

/**
 * Sanitized markup for a preview. Nothing in it may load or navigate: remote sources are dropped
 * (the frame's CSP would block them anyway), image maps are removed, and only an `<a>` keeps a link
 * target, because the click handler in `frameFor` is the one route a link has out of the frame.
 */
export function sanitizePreview(source: string): SanitizedPreview {
  const html = DOMPurify.sanitize(source, {
    WHOLE_DOCUMENT: true,
    RETURN_DOM: true,
    ADD_TAGS: ['style'],
    FORBID_TAGS: ['script', 'iframe', 'frame', 'frameset', 'object', 'embed', 'form', 'link', 'meta', 'base', 'portal', 'area', 'map'],
    FORBID_ATTR: ['srcset', 'action', 'formaction', 'ping', 'target', 'usemap'],
    ALLOWED_URI_REGEXP: /^(?:https?:|data:image\/(?:png|gif|jpeg|webp);|#)/i
  }) as HTMLElement;
  for (const el of html.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const value = attr.value.trim();
      const dataImage = /^data:image\//i.test(value);
      // SVG <image href> loads an image: a data: image stays, like an <img src="data:…">.
      const loads = ['src', 'poster', 'background', 'xlink:href'].includes(attr.name) || (attr.name === 'href' && el.localName === 'image');
      // Any other non-<a> href is a way out, unless it points inside the document (#id).
      const leaves = attr.name === 'href' && el.localName !== 'a' && el.localName !== 'image' && !value.startsWith('#');
      if ((loads && !dataImage) || leaves) el.removeAttribute(attr.name);
    }
  }
  const body = html.querySelector('body');
  const attrs = ['id', 'class', 'style']
    .map((name) => [name, body?.getAttribute(name)] as const)
    .filter((pair): pair is readonly [string, string] => !!pair[1])
    .map(([name, value]) => ` ${name}="${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}"`)
    .join('');
  return { head: [...html.querySelectorAll('head style')].map((s) => s.outerHTML).join(''), body: body?.innerHTML ?? '', bodyAttrs: attrs };
}

function themeTokens(): string {
  const cs = getComputedStyle(document.documentElement);
  const font = getComputedStyle(document.body).fontFamily || 'system-ui, sans-serif';
  const vars = PREVIEW_TOKENS.map((t) => [t, cs.getPropertyValue(t).trim()] as const).filter(([, v]) => v && !/[;{}<]/.test(v));
  return `:root{${vars.map(([t, v]) => `${t}:${v};`).join('')}color-scheme:${document.documentElement.getAttribute('data-scheme') === 'dark' ? 'dark' : 'light'};}` +
    `html,body{margin:0;background:transparent;color:var(--fg);font-family:${font.replace(/[;{}<]/g, '')};font-size:14px;line-height:1.5;}body{padding:12px;}*{box-sizing:border-box;}`;
}

/** The whole `srcdoc` for a preview: CSP first, then theme tokens, then the sanitized markup. */
export function previewDocument(source: string): string {
  const { head, body, bodyAttrs } = sanitizePreview(source);
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}"><style>${themeTokens()}</style>${head}</head><body${bodyAttrs}>${body}</body></html>`;
}

/**
 * A preview frame. Inline (`maxHeight` a number) it is fitted to its content up to that cap; in
 * the Expand dialog (`'fill'`) it fills the dialog instead and is never fitted: an unbounded fit
 * feeds back into `100vh` content and grows without end.
 */
function frameFor(source: string, binding: Binding, maxHeight: number | 'fill'): HTMLIFrameElement {
  const frame = document.createElement('iframe');
  frame.className = 'visual-preview';
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.setAttribute('loading', 'lazy');
  frame.title = 'HTML preview';
  frame.dataset.source = source;
  frame.srcdoc = previewDocument(source);
  openers.set(frame, binding);
  if (maxHeight === 'fill') frame.classList.add('visual-preview-fill');
  frame.addEventListener('load', () => {
    const doc = frame.contentDocument;
    if (!doc) return;
    if (maxHeight !== 'fill') {
      let watcher: ResizeObserver | undefined;
      const fit = () => {
        // Removed from the page: stop watching for good. Unbound (its install disposed): leave
        // the frame alone until an install binds it again.
        if (!frame.isConnected) return watcher?.disconnect();
        if (!openers.has(frame)) return;
        const h = Math.max(doc.documentElement.scrollHeight, doc.body?.scrollHeight ?? 0, 40);
        frame.style.height = `${Math.min(h, maxHeight)}px`;
      };
      fit();
      if (typeof ResizeObserver !== 'undefined' && doc.body) (watcher = resizeObserver('visualFrame', fit)).observe(doc.body);
    }
    // The frame cannot navigate (no allow-top-navigation, CSP blocks loads), so a link only
    // works through here: web links open in the system browser, anything else does nothing.
    doc.addEventListener('click', (e) => {
      // `a` matches HTML and SVG links alike; the sanitizer left no other element a link target.
      const a = (e.target as Element | null)?.closest?.('a');
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute('href') ?? '';
      if (/^https?:\/\//i.test(href)) openers.get(frame)?.open(href);
    });
  });
  return frame;
}

function setView(block: HTMLElement, view: 'diagram' | 'code'): void {
  block.dataset.view = view;
  const toggle = block.querySelector<HTMLElement>('[data-visual-toggle]');
  if (!toggle) return;
  const kind = (block.dataset.visualKind as Kind | undefined) ?? 'chart';
  toggle.textContent = view === 'diagram' ? 'Code' : LABEL[kind];
  toggle.title = view === 'diagram' ? 'Show the source' : `Show the ${LABEL[kind].toLowerCase()}`;
}

function note(block: HTMLElement, text: string, detail: string): void {
  const el = document.createElement('span');
  el.className = 'codeblock-note';
  el.textContent = text;
  el.title = detail;
  const copy = block.querySelector('.codeblock-bar [data-copy]');
  if (copy) copy.before(el);
  else block.querySelector('.codeblock-bar')?.append(el);
}

/** The width a chart inside `el` is drawn at: its content box, or the default before layout. */
function chartWidth(el: Element): number {
  const style = getComputedStyle(el);
  return el.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
}

/** Draws (or redraws) a chart into `view` at its current width; the error when it cannot. */
function drawChart(view: HTMLElement, source: string, width: number): string | undefined {
  const chart = renderChart(source, width > 0 ? width : undefined);
  if ('error' in chart) return chart.error;
  view.innerHTML = DOMPurify.sanitize(chart.html, { USE_PROFILES: { svg: true, html: true } });
  view.dataset.chartWidth = String(Math.round(width));
  return undefined;
}

function hydrate(code: HTMLElement, binding: Binding, resized: ResizeObserver | undefined, initialView: 'diagram' | 'code' = 'diagram'): void {
  const block = code.closest<HTMLElement>('.codeblock');
  // A streaming reply re-renders constantly and its last block may be half written.
  if (!block || block.closest('.md.streaming')) return;
  const source = (code.textContent ?? '').trim();
  if (!source) return;
  const kind: Kind = code.classList.contains('lang-chart') ? 'chart' : 'preview';
  const view = document.createElement('div');
  view.className = 'codeblock-diagram';
  if (kind === 'chart') {
    // The view is not in the document yet; the block's width less the view's padding stands in.
    const error = drawChart(view, source, block.clientWidth - 28);
    if (error) {
      block.dataset.visual = 'error';
      note(block, 'Chart could not be drawn', error);
      return;
    }
    resized?.observe(view);
  } else {
    view.classList.add('codeblock-preview');
    view.append(frameFor(source, binding, PREVIEW_MAX_HEIGHT));
  }
  block.querySelector('pre')?.before(view);
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'codeblock-copy codeblock-view';
  toggle.dataset.visualToggle = '';
  const copy = block.querySelector('.codeblock-bar [data-copy]');
  if (copy) copy.before(toggle);
  else block.querySelector('.codeblock-bar')?.append(toggle);
  block.dataset.visual = 'rendered';
  block.dataset.visualKind = kind;
  markVisual(block, kind);
  setView(block, initialView);
}

let cloneSeq = 0;
/**
 * A copy of a drawn visual for the Expand dialog. A Mermaid SVG keys its styles and arrowheads on
 * ids (and some diagrams use unprefixed ones, such as sequence actors), and the original stays in
 * the transcript (hidden in the Code view), so every id in the copy is renamed, along with every
 * reference to it: `#id` and `url(#id)` in attributes and `#id` selectors in its <style>. Text is
 * left alone, so a label that happens to spell an id is not changed.
 */
function cloneVisual(drawn: HTMLElement, into: HTMLElement): void {
  for (const child of drawn.childNodes) into.append(child.cloneNode(true));
  const suffix = `-x${++cloneSeq}`;
  const renamed = new Map<string, string>();
  for (const el of into.querySelectorAll('[id]')) {
    renamed.set(el.id, `${el.id}${suffix}`);
    el.id = `${el.id}${suffix}`;
  }
  if (!renamed.size) return;
  const escaped = [...renamed.keys()].sort((a, b) => b.length - a.length).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const refs = new RegExp(`#(${escaped.join('|')})(?![\\w-])`, 'g');
  const rename = (text: string) => text.replace(refs, (_m, old: string) => `#${renamed.get(old) ?? old}`);
  for (const el of into.querySelectorAll('*')) {
    if (el.localName === 'style') {
      el.textContent = rename(el.textContent ?? '');
      continue;
    }
    for (const attr of [...el.attributes]) {
      if (attr.name === 'id') continue;
      if (ID_LIST_ATTRS.has(attr.name)) {
        // Bare id lists (aria-labelledby="title-1 desc-1") point at ids without a '#'.
        el.setAttribute(attr.name, attr.value.split(/\s+/).map((ref) => renamed.get(ref) ?? ref).join(' '));
      } else if (attr.value.includes('#')) el.setAttribute(attr.name, rename(attr.value));
    }
  }
}

/** Attributes whose value is a space-separated list of bare element ids. */
const ID_LIST_ATTRS = new Set(['aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-owns', 'aria-flowto', 'aria-details', 'aria-errormessage', 'aria-activedescendant', 'for']);

function reset(block: HTMLElement): void {
  for (const el of block.querySelectorAll('.codeblock-diagram, .codeblock-note, [data-visual-toggle]')) el.remove();
  unmarkVisual(block);
  delete block.dataset.visual;
  delete block.dataset.visualKind;
  delete block.dataset.view;
}

/** Opens a copy of a drawn visual in a modal dialog; closing removes it. */
export function openExpanded(block: HTMLElement, openExternal: (url: string) => void): HTMLDialogElement | undefined {
  const drawn = block.querySelector<HTMLElement>('.codeblock-diagram');
  if (!drawn) return undefined;
  const dialog = document.createElement('dialog');
  dialog.className = 'visual-dialog';
  dialog.setAttribute('aria-label', block.querySelector('.codeblock-lang')?.textContent ?? 'Visual');
  const bar = document.createElement('div');
  bar.className = 'visual-dialog-bar';
  const title = document.createElement('span');
  title.textContent = block.querySelector('.codeblock-lang')?.textContent ?? '';
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'codeblock-copy';
  close.dataset.visualClose = '';
  close.textContent = 'Close';
  bar.append(title, close);
  const body = document.createElement('div');
  body.className = 'visual-dialog-body codeblock-diagram';
  const frame = drawn.querySelector<HTMLIFrameElement>('iframe.visual-preview');
  const chartSource = block.dataset.visualKind === 'chart' ? (block.querySelector('pre code')?.textContent ?? '').trim() : undefined;
  // A frame's document does not survive cloning, so the preview is framed afresh, filling the dialog.
  if (frame) body.append(frameFor(frame.dataset.source ?? '', { open: openExternal, install: dialog }, 'fill'));
  else if (!chartSource) cloneVisual(drawn, body);
  dialog.append(bar, body);
  document.body.append(dialog);
  const done = () => dialog.remove();
  dialog.addEventListener('close', done);
  dialog.addEventListener('click', (e) => {
    // A click on the backdrop lands on the dialog itself; the Close button closes too.
    if (e.target === dialog || (e.target as HTMLElement).closest('[data-visual-close]')) {
      if (typeof dialog.close === 'function' && dialog.open) dialog.close();
      done();
    }
  });
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') done();
  });
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  // Only an open dialog has a width: the chart is drawn again at it, so its text keeps its size
  // instead of scaling up with the figure.
  if (chartSource && drawChart(body, chartSource, chartWidth(body))) cloneVisual(drawn, body);
  close.focus();
  return dialog;
}

function watchTheme(): void {
  if (themeObserver) return;
  themeObserver = new MutationObserver(() => {
    for (const redraw of roots) redraw();
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-scheme', 'data-palette'] });
}

/**
 * Draws the chart and preview blocks under `root`, now and as Markdown is mounted there, and handles
 * the Code toggle and Expand for every visual card (Mermaid's included). Returns the cleanup.
 */
export function installVisualBlocks(root: HTMLElement, openExternal: (url: string) => void): () => void {
  if (typeof MutationObserver === 'undefined') return () => undefined;
  const binding: Binding = { open: openExternal, install: {} };
  // A chart drawn for one column width is drawn again once the column is noticeably wider or
  // narrower (a resized window or side panel), so its text never scales away from 11px.
  const resized =
    typeof ResizeObserver === 'undefined'
      ? undefined
      : resizeObserver('visualBlock', (entries) => {
          for (const { target } of entries) {
            const view = target as HTMLElement;
            const source = view.closest('.codeblock')?.querySelector('pre code')?.textContent?.trim();
            const width = chartWidth(view);
            if (!source || !view.isConnected || width <= 0 || Math.abs(width - Number(view.dataset.chartWidth)) < 24) continue;
            drawChart(view, source, width);
          }
        });
  const scan = () => {
    for (const code of root.querySelectorAll<HTMLElement>(UNDRAWN)) hydrate(code, binding, resized);
    // Charts an earlier install drew (handlers are reinstalled on the same root when the session
    // changes) are watched by this install's observer too; observing twice is a no-op.
    if (resized) for (const view of root.querySelectorAll<HTMLElement>(".codeblock[data-visual-kind='chart'] > .codeblock-diagram")) resized.observe(view);
    // Previews framed by an earlier install route their links to this install's opener.
    for (const frame of root.querySelectorAll<HTMLIFrameElement>('iframe.visual-preview')) openers.set(frame, binding);
  };
  // Charts paint from CSS variables and follow the theme by themselves; a preview's tokens are
  // copied into its frame, so previews are framed again, keeping the view the reader chose.
  const redraw = () => {
    for (const block of root.querySelectorAll<HTMLElement>(".codeblock[data-visual-kind='preview']")) {
      const view = block.dataset.view === 'code' ? 'code' : 'diagram';
      reset(block);
      const code = block.querySelector<HTMLElement>('pre > code');
      if (code) hydrate(code, binding, resized, view);
    }
    scan();
  };
  const onClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    const expand = target.closest?.('[data-visual-expand]');
    if (expand) {
      const block = expand.closest<HTMLElement>('.codeblock');
      if (block) {
        e.preventDefault();
        openExpanded(block, openExternal);
      }
      return;
    }
    const toggle = target.closest?.('[data-visual-toggle]');
    const block = toggle?.closest<HTMLElement>('.codeblock');
    if (!block) return;
    e.preventDefault();
    setView(block, block.dataset.view === 'diagram' ? 'code' : 'diagram');
  };
  const observer = new MutationObserver(scan);
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  root.addEventListener('click', onClick);
  roots.add(redraw);
  watchTheme();
  scan();
  return () => {
    observer.disconnect();
    resized?.disconnect();
    // Unbind only what this install bound: a newer install on the same root keeps its own.
    for (const frame of root.querySelectorAll<HTMLIFrameElement>('iframe.visual-preview')) if (openers.get(frame) === binding) openers.delete(frame);
    root.removeEventListener('click', onClick);
    roots.delete(redraw);
  };
}
