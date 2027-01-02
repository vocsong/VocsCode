/**
 * DOMPurify for model-written rich markup: raw HTML in Markdown and ```html-preview blocks.
 *
 * Both callers narrow ALLOWED_URI_REGEXP to the few link targets they accept, and DOMPurify tests
 * that pattern against every attribute it does not know to be URI-free. Without the list below it
 * drops `viewBox`, `d`, `x`, `fill` and the rest, and an inline SVG collapses into black shapes.
 */
import DOMPurify, { type Config, type UponSanitizeAttributeHook } from 'dompurify';

/** CSS paint and reference attributes: a color or keyword, but also `url(...)`. See `localPaint`. */
const PAINT_ATTRS = ['fill', 'stroke', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end'];

/**
 * Attributes that never hold a URL, so the URI check is waived for them by name. Never add one that
 * can load or navigate (href, src, action, background, …) or that drives an SVG animation (values,
 * begin, dur, attributeName, …).
 */
const URI_FREE_ATTRS = [
  // HTML layout
  'align', 'bgcolor', 'border', 'cellpadding', 'cellspacing', 'colspan', 'dir', 'lang', 'rowspan', 'scope', 'span', 'start', 'valign',
  // SVG geometry
  'viewBox', 'preserveAspectRatio', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy', 'd', 'points',
  'pathLength', 'transform', 'transform-origin', 'overflow', 'version',
  // SVG paint
  'color', 'opacity', 'display', 'visibility', 'fill-opacity', 'fill-rule', 'clip-rule', 'paint-order', 'vector-effect', 'shape-rendering',
  'stroke-width', 'stroke-opacity', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit',
  // SVG gradients, patterns, clips, masks and markers
  'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform', 'spreadMethod', 'patternUnits', 'patternContentUnits',
  'patternTransform', 'clipPathUnits', 'maskUnits', 'maskContentUnits', 'mask-type', 'markerWidth', 'markerHeight', 'markerUnits', 'orient',
  'refX', 'refY',
  // SVG shadows and blurs
  'filterUnits', 'primitiveUnits', 'in', 'in2', 'result', 'mode', 'operator', 'stdDeviation', 'flood-color', 'flood-opacity',
  // SVG text
  'dx', 'dy', 'text-anchor', 'dominant-baseline', 'alignment-baseline', 'baseline-shift', 'font-family', 'font-size', 'font-style',
  'font-variant', 'font-weight', 'letter-spacing', 'word-spacing', 'text-decoration', 'text-rendering', 'textLength', 'lengthAdjust',
  'startOffset', 'writing-mode'
];

/**
 * Whether paint stays inside its own document. With local `url(#id)` references set aside, naming
 * anything else takes another `url(`, a quoted string (`image-set("…")`) or a CSS escape (`u\72l(`).
 * Only CSS whitespace may pad the reference: after any other, `#id` is part of a relative URL.
 */
const localPaint = (value: string): boolean => !/url\(|["'\\]/i.test(value.replace(/url\([ \t\r\n\f]*(["']?)#[^\s"'()\\]+\1[ \t\r\n\f]*\)/gi, ''));

/** SVG elements that load their href as an image. */
const SVG_IMAGES = ['image', 'feimage'];

const checkAttribute: UponSanitizeAttributeHook = (node, data) => {
  const { attrName: name, attrValue: value } = data;
  if (PAINT_ATTRS.includes(name)) data.keepAttr = localPaint(value);
  // These load their href like <img src>, so an https link target is not one they may keep.
  else if ((name === 'href' || name === 'xlink:href') && SVG_IMAGES.includes(node.nodeName.toLowerCase())) data.keepAttr = /^(?:data:image\/|#)/i.test(value);
};

/** Runs `sanitize` with the paint check on: a hook is global, and Mermaid and charts have their own rules. */
function withAttributeCheck<T>(sanitize: () => T): T {
  DOMPurify.addHook('uponSanitizeAttribute', checkAttribute);
  try {
    return sanitize();
  } finally {
    DOMPurify.removeHook('uponSanitizeAttribute', checkAttribute);
  }
}

const withUriFree = (config: Config): Config => ({
  ...config,
  ADD_URI_SAFE_ATTR: [...URI_FREE_ATTRS, ...PAINT_ATTRS, ...(config.ADD_URI_SAFE_ATTR ?? [])]
});

/** Attributes whose value is a space-separated list of bare element ids. */
export const ID_LIST_ATTRS = new Set(['aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-owns', 'aria-flowto', 'aria-details', 'aria-errormessage', 'aria-activedescendant', 'for']);

/** A short, stable id suffix for a scope name (32-bit FNV-1a). */
function scopeSuffix(scope: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < scope.length; i++) hash = Math.imul(hash ^ scope.charCodeAt(i), 0x01000193) >>> 0;
  return `-r${hash.toString(16).padStart(8, '0')}`;
}

/**
 * Replies share one page, and models reuse ids such as `grad`, even within a reply, so the ids of
 * each outermost SVG get their own suffix: the reply's, then the SVG's position in it. A reference
 * means its own SVG first, then the first element of the reply with that id. Every local `url(#id)`
 * gets a suffix, defined here or not, so none reaches another reply. HTML ids stay as written.
 */
function scopeSvgIds(root: HTMLElement, suffix: string): void {
  const drawings = new Map<Element, { suffix: string; ids: Set<string> }>();
  let count = 0;
  for (const svg of root.querySelectorAll('svg')) {
    if (drawings.has(svg)) continue;
    const drawing = { suffix: `${suffix}-${count++}`, ids: new Set<string>() };
    for (const el of [svg, ...svg.querySelectorAll('*')]) drawings.set(el, drawing);
  }
  // The suffix of the first element with an id ('' for HTML), and of the first one inside an SVG.
  const first = new Map<string, string>();
  const firstDrawn = new Map<string, string>();
  for (const el of root.querySelectorAll('[id]')) {
    const { id } = el;
    const drawing = drawings.get(el);
    if (!first.has(id)) first.set(id, drawing?.suffix ?? '');
    if (!drawing) continue;
    if (!firstDrawn.has(id)) firstDrawn.set(id, drawing.suffix);
    drawing.ids.add(id);
    el.id = id + drawing.suffix;
  }
  for (const el of root.querySelectorAll('*')) {
    const drawing = drawings.get(el);
    const idSuffix = (id: string) => (drawing?.ids.has(id) ? drawing.suffix : first.get(id) ?? '');
    const paintSuffix = (id: string) => (drawing?.ids.has(id) ? drawing.suffix : firstDrawn.get(id) ?? drawing?.suffix ?? suffix);
    for (const { name, value } of [...el.attributes]) {
      let scoped = value;
      if (ID_LIST_ATTRS.has(name)) {
        const ids = value.split(/\s+/);
        if (ids.some(idSuffix)) scoped = ids.map((id) => id + idSuffix(id)).join(' ');
      } else if (name === 'style' || PAINT_ATTRS.includes(name)) {
        // An inline style may hold CSS escapes, such as `\#` for the `#` or `\)` inside the id.
        scoped = value.replace(/(url\([ \t\r\n\f]*)(?:(["'])(\\?#)((?:\\.|[^"'\\])+)\2|(\\?#)((?:\\.|[^\s"'()\\])+))/gi, (_match, open: string, quote = '', quotedHash = '', quoted = '', bareHash = '', bare = '') => {
          const id: string = quoted || bare;
          return `${open}${quote}${quotedHash}${bareHash}${id}${paintSuffix(id.replace(/\\(?![0-9a-f])/gi, ''))}${quote}`;
        });
      }
      if (scoped !== value) el.setAttribute(name, scoped);
    }
  }
}

/** Sanitized markup for the app's own page. With `idScope`, the ids of each SVG are private to it and that scope. */
export function sanitizeRichHtml(source: string, config: Config, idScope?: string): string {
  if (idScope === undefined) return withAttributeCheck(() => DOMPurify.sanitize(source, { ...withUriFree(config), RETURN_DOM: false, RETURN_DOM_FRAGMENT: false }));
  const body = withAttributeCheck(() => DOMPurify.sanitize(source, { ...withUriFree(config), RETURN_DOM: true })) as HTMLElement;
  scopeSvgIds(body, scopeSuffix(idScope));
  return body.innerHTML;
}

/** The whole sanitized document, for a caller that still has to inspect it. */
export const sanitizeRichDocument = (source: string, config: Config): HTMLElement =>
  withAttributeCheck(() => DOMPurify.sanitize(source, { ...withUriFree(config), WHOLE_DOCUMENT: true, RETURN_DOM: true }) as HTMLElement);
