/** Markdown rendering for transcript messages, sanitized before it reaches the DOM. */
import { Marked, Renderer, type RendererObject, type Tokens } from 'marked';
import { isGithubRepoSlug, matchPullRequestShorthand } from '../../shared/github-pull-request';
import { imageMimeType } from '../../shared/image-files';
import { joinRelative, parseFileLink, parseFileRef, type FileRef } from './file-refs';
import { installMermaidDiagrams } from './mermaid-diagrams';
import { sanitizeRichHtml } from './sanitize-rich';
import { installVisualBlocks } from './visual-blocks';

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface MarkdownOptions {
  /**
   * Render inline code spans and relative links that look like workspace files as file references
   * carrying `data-file`. Callers that install handlers with an `openFile` callback opt in; the
   * plain renderer (skills, issue bodies) leaves them as ordinary text.
   */
  fileLinks?: boolean;
  /** Reuse and retain rendered HTML (default true). Set false for intermediate streaming renders. */
  cache?: boolean;
  /**
   * Workspace-relative folder of the markdown file being rendered. Relative link targets inside a
   * file are relative to that file (`../src/a.ts` in `docs/guide.md`), not to the workspace root.
   */
  fileBase?: string;
  /**
   * GitHub `owner/repo` slug for the active session. When set alongside `fileLinks`, explicit
   * pull-request shorthand (`PR #27`, `pull request #27`) in prose expands to a GitHub PR link.
   */
  githubRepo?: string;
  /**
   * Names this message, so SVG ids in it stay the same while it streams and never match another
   * message's. Defaults to the source text, which keeps different texts apart.
   */
  idScope?: string;
}

/** Extra attributes on a file reference: the line number, when the mention carried one. */
const fileAttrs = (ref: FileRef): string => (ref.line ? ` data-line="${ref.line}"` : '');
const fileTitle = (ref: FileRef): string =>
  ref.path.endsWith('/') ? `Show ${ref.path} in the Files panel` : `Preview ${ref.path}${ref.line ? ` at line ${ref.line}` : ''}`;

/** Per-parse state; `parse` is synchronous, so module scope is safe. */
let fileBase: string | undefined;
let activeGithubRepo: string | undefined;
/** Inside a link, a code span is part of the link's text, never a second, nested file link. */
let linkDepth = 0;

/** What a link target names in the workspace, if anything, with `fileBase` applied to relative targets. */
function linkFileRef(href: string): FileRef | null {
  if (fileBase !== undefined && !/^(?:[A-Za-z][A-Za-z0-9+.-]*:|[\\/#])/.test(href.trim())) {
    const joined = joinRelative(fileBase, href.trim());
    return joined === null ? null : parseFileLink(joined, { any: true });
  }
  return parseFileLink(href, { any: true });
}

/**
 * Paths an author wrote as plain prose: a drive path (`G:\repo\out`), a relative path carrying a
 * known file extension with an optional `:line` / `#Lline` suffix (`src/app.ts:42`), or a whole
 * trailing-slash folder (`docs/wiki/`, `.vstack/`). Prose is not marked as a path the way a code
 * span is, so single-segment non-dot folders (`w/`), slashless prefixes (`src/main/handlers`),
 * dates (`12/08/2026`), and bare hostnames (`example.com/docs/`) stay text.
 */
const PROSE_PATH =
  /(?<![\w/.@:-])(?:[A-Za-z]:[\\/][^\s<>"'`|?*]+|(?:[A-Za-z0-9_.@-]+\/)+[A-Za-z0-9_.@-]+\.[A-Za-z][A-Za-z0-9]{0,9}(?:(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?)|(?:#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?))?|(?:(?:[A-Za-z0-9_.@-]+\/){2,}|\.[A-Za-z0-9_-]+\/)(?![A-Za-z0-9_.@\\/-]))/g;

function isProseFolderFalsePositive(path: string): boolean {
  if (!path.endsWith('/')) return false;
  const segments = path.slice(0, -1).split('/');
  if (segments.every((seg) => /^\d+$/.test(seg))) return true;
  return /^[^.].*\.[A-Za-z]{2,}$/.test(segments[0] ?? '');
}

/** Links explicit `PR #N` / `pull request #N` mentions in an unlinked prose gap and escapes the rest. */
function linkPrShorthand(text: string): string {
  const repo = activeGithubRepo;
  if (!repo) return escapeHtml(text);
  let out = '';
  let at = 0;
  for (const match of matchPullRequestShorthand(text)) {
    const start = match.index ?? 0;
    const href = `https://github.com/${repo}/pull/${match[1]}`;
    out += escapeHtml(text.slice(at, start)) +
      `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${escapeHtml(match[0])}</a>`;
    at = start + match[0].length;
  }
  return out + escapeHtml(text.slice(at));
}

/** Escapes everything the prose did not turn into a file reference or pull-request link. */
function linkProsePaths(text: string): string {
  let out = '';
  let at = 0;
  for (const match of text.matchAll(PROSE_PATH)) {
    const trimmed = match[0].replace(/[.,;:)\]]+$/, '');
    const start = match.index ?? 0;
    const isDrive = /^[A-Za-z]:[\\/]/.test(trimmed);
    // A drive path has no extension filter: `G:\repo\name` is unambiguous. Relative file/folder
    // branches are already narrowed above so `parseFileRef` cannot turn prose into a link.
    const ref = trimmed.length > 2 ? parseFileRef(trimmed, { link: true, any: isDrive }) : null;
    if (!ref || (!isDrive && isProseFolderFalsePositive(ref.path))) continue;
    const inner = escapeHtml(trimmed);
    out += linkPrShorthand(text.slice(at, start)) +
      `<a class="file-ref" role="link" tabindex="0" data-file="${escapeHtml(ref.path)}"${fileAttrs(ref)} title="${escapeHtml(fileTitle(ref))}">${inner}</a>`;
    at = start + trimmed.length;
  }
  return out + linkPrShorthand(text.slice(at));
}

const ALERT_LABELS: Record<string, string> = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution'
};
// Intentionally accepts both GitHub's standalone-marker form (`> [!NOTE]\n> body`) and inline text
// (`> [!NOTE] body`) because models frequently emit the inline form in chat transcripts.
const ALERT_PREFIX = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)/i;

/**
 * An image whose target CommonMark would mangle: a path with spaces is not a link target at all,
 * and a Windows path loses the backslash in `\.vocs-code`. Agents write both, so take the path as is.
 */
const RAW_IMAGE_PATH = /^!\[([^\]\n]*)\]\(((?:[^()<>"\n]|\([^()<>"\n]*\))*?\.[A-Za-z]{3,4})\)/;

function rawImagePath(src: string): Tokens.Image | undefined {
  const match = RAW_IMAGE_PATH.exec(src);
  const href = match?.[2]?.trim();
  // Otherwise it is ordinary Markdown, where `a\_b.png` is an escaped underscore. A backslash before
  // a letter is never an escape, so with a drive in front it marks the whole target as a path.
  if (!match || !href || !(/^[A-Za-z]:(?:\\|\/.*(?<!\\)\\[A-Za-z0-9])/.test(href) || href.includes(' ')) || !imageMimeType(href)) return undefined;
  return { type: 'image', raw: match[0], href, title: null, text: match[1] ?? '', tokens: [] };
}

/**
 * Pictures written together (`![A](a.png)` on adjacent lines) are a comparison, shown as a grid.
 * A line of prose directly above them stays a paragraph over the grid.
 */
function splitGallery(token: Tokens.Paragraph): { lead: Tokens.Generic[]; images: Tokens.Generic[] } | null {
  const tokens: Tokens.Generic[] = token.tokens;
  const gap = (child: Tokens.Generic) => child.type === 'br' || (child.type === 'text' && !child.raw.trim());
  let start = tokens.length;
  while (start > 0) {
    const child = tokens[start - 1];
    if (!child || !(child.type === 'image' || gap(child))) break;
    start--;
  }
  const images = tokens.slice(start).filter((child) => child.type === 'image');
  const lead = tokens.slice(0, start);
  const startsLine = !lead.length || /\n\s*$/.test(lead.at(-1)?.raw ?? '') || tokens[start]?.type === 'br' || /^\s*\n/.test(tokens[start]?.raw ?? '');
  return images.length > 1 && startsLine ? { lead, images } : null;
}

function buildRenderer(fileLinks: boolean): RendererObject {
  return {
    blockquote(token: Tokens.Blockquote) {
      const first = token.tokens?.[0];
      if (first?.type === 'paragraph' && first.tokens?.length) {
        const lead = first.tokens[0];
        if (lead?.type === 'text') {
          const match = ALERT_PREFIX.exec(lead.text);
          const kind = match?.[1]?.toLowerCase();
          if (match && kind) {
            const label = ALERT_LABELS[kind];
            if (label) {
              const remainder = lead.text.slice(match[0].length);
              let restInline = first.tokens.slice(1);
              if (remainder) {
                restInline = [{ ...lead, text: remainder, raw: remainder, tokens: undefined }, ...restInline];
              } else if (restInline[0]?.type === 'br') {
                restInline = restInline.slice(1);
              }
              const blocks = restInline.length
                ? [{ ...first, tokens: restInline }, ...token.tokens.slice(1)]
                : token.tokens.slice(1);
              const body = this.parser.parse(blocks);
              return `<div class="md-alert md-alert-${kind}" role="note"><div class="md-alert-title">${label}</div>${body}</div>\n`;
            }
          }
        }
      }
      return Renderer.prototype.blockquote.call(this, token);
    },
    paragraph(token) {
      const gallery = fileLinks ? splitGallery(token) : null;
      if (gallery) {
        const lead = gallery.lead.length ? `<p>${this.parser.parseInline(gallery.lead)}</p>\n` : '';
        return `${lead}<div class="md-gallery">${this.parser.parseInline(gallery.images)}</div>\n`;
      }
      return Renderer.prototype.paragraph.call(this, token);
    },
    table(token) {
      // Keep Marked's native table (including alignments and inline tokens) inside a scrollport.
      return `<div class="md-table" role="region" aria-label="Scrollable table" tabindex="0">${Renderer.prototype.table.call(this, token)}</div>\n`;
    },
    checkbox({ checked }) {
      // A task-list box. Marked's own <input type="checkbox"> would be stripped with every
      // <input>, leaving a checklist with no state; a drawn box keeps it and has nothing to submit.
      return `<span class="md-task${checked ? ' md-task-done' : ''}" role="img" aria-label="${checked ? 'Done' : 'Not done'}"></span> `;
    },
    code({ text, lang }) {
      const language = (lang ?? '').split(/\s+/)[0];
      return `<div class="codeblock"><div class="codeblock-bar"><span class="codeblock-lang">${escapeHtml(language || 'text')}</span><button class="codeblock-copy" data-copy type="button" title="Copy">Copy</button></div><pre><code class="lang-${escapeHtml(language)}">${escapeHtml(text)}</code></pre></div>`;
    },
    link(token: Tokens.Link) {
      const { href, title } = token;
      linkDepth++;
      let inner: string;
      try {
        // The link text is markdown too: `[`a.ts`](a.ts)` shows code, not literal backticks.
        inner = token.tokens?.length ? this.parser.parseInline(token.tokens) : escapeHtml(token.text);
      } finally {
        linkDepth--;
      }
      if (/^https?:\/\//i.test(href ?? '')) {
        return `<a href="${escapeHtml(href)}" title="${escapeHtml(title ?? '')}" target="_blank" rel="noreferrer">${inner}</a>`;
      }
      const ref = fileLinks ? linkFileRef(href ?? '') : null;
      if (ref) {
        return `<a class="file-ref" role="link" tabindex="0" data-file="${escapeHtml(ref.path)}"${fileAttrs(ref)} title="${escapeHtml(fileTitle(ref))}">${inner}</a>`;
      }
      // Nothing here can open it (mailto:, an anchor, a path outside reach, a script URL): plain text,
      // so nothing looks clickable that is not. The target itself is dropped, never echoed.
      return `<span class="md-link-text"${title ? ` title="${escapeHtml(title)}"` : ''}>${inner}</span>`;
    },
    codespan({ text }) {
      if (fileLinks && linkDepth === 0) {
        // A backticked path is the author saying "this is a path": folders without a trailing
        // slash and files whose extension is not on the list count too, and the drawer resolves it.
        const ref = parseFileRef(text, { any: true });
        if (ref) {
          return `<code class="file-ref" role="link" tabindex="0" data-file="${escapeHtml(ref.path)}"${fileAttrs(ref)} title="${escapeHtml(fileTitle(ref))}">${escapeHtml(text)}</code>`;
        }
      }
      return `<code>${escapeHtml(text)}</code>`;
    },
    text(token: Tokens.Text | Tokens.Escape) {
      const t = token as Tokens.Text & { escaped?: boolean };
      if (t.tokens?.length) return this.parser.parseInline(t.tokens);
      if (t.escaped) return escapeHtml(t.text);
      // A link's own text is not a second link (no nested anchors), and the plain renderer used for
      // skills and issue bodies leaves paths as text.
      return fileLinks && linkDepth === 0 ? linkProsePaths(t.text) : escapeHtml(t.text);
    },
    html({ text }) {
      // Authored HTML cannot declare a file reference. `data-file`/`data-line` are the renderer's
      // own channel, and honouring a model-written one would let a reply name any local file.
      return text.replace(/\sdata-(?:file|line)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
    },
    image({ href, title, text }) {
      // Transcript images are inert until the assistant resolves them in its own workspace.
      // Never put local paths (or arbitrary URL schemes) into a browser image request.
      if (fileLinks) return `<span data-local-image="${escapeHtml(href ?? '')}" data-image-alt="${escapeHtml(text)}">${escapeHtml(text || 'Image')} (image unavailable)</span>`;
      return `<img src="${escapeHtml(href ?? '')}" alt="${escapeHtml(text)}"${title ? ` title="${escapeHtml(title)}"` : ''}>`;
    }
  };
}

const instances = new Map<string, Marked>();
function renderer(fileLinks: boolean): Marked {
  const key = fileLinks ? 'L' : 'P';
  let instance = instances.get(key);
  if (!instance) {
    instance = new Marked({ gfm: true, breaks: false });
    instance.use({ renderer: buildRenderer(fileLinks) });
    if (fileLinks) instance.use({ tokenizer: { link: (src) => rawImagePath(src) ?? false } });
    instances.set(key, instance);
  }
  return instance;
}

// Budget retained source keys + sanitized HTML as UTF-16 (2 bytes/code unit). The entry cap
// also bounds Map/object overhead; oversized replies render normally without displacing hits.
const CACHE_MAX_BYTES = 4 * 1024 * 1024;
const CACHE_MAX_ENTRIES = 500;
const cache = new Map<string, { html: string; bytes: number }>();
let cacheBytes = 0;

export function renderMarkdown(md: string, opts: MarkdownOptions = {}): string {
  if (!md) return '';
  const fileLinks = !!opts.fileLinks;
  const base = fileLinks ? opts.fileBase : undefined;
  const repo = fileLinks && isGithubRepoSlug(opts.githubRepo) ? opts.githubRepo : undefined;
  // Only an SVG has ids to scope; any other message renders and caches the same wherever it appears.
  const idScope = /<svg/i.test(md) ? opts.idScope ?? md : undefined;
  const scopeKey = idScope !== undefined && opts.idScope !== undefined ? `S${idScope.length}:${idScope}` : '';
  const key = opts.cache === false
    ? undefined
    : `${fileLinks ? 'L' : 'P'}${base !== undefined ? `B${base.length}:${base}` : ''}${repo !== undefined ? `R${repo.length}:${repo}` : ''}${scopeKey}:${md}`;
  if (key !== undefined) {
    const hit = cache.get(key);
    if (hit !== undefined) {
      cache.delete(key);
      cache.set(key, hit);
      return hit.html;
    }
  }
  let html: string;
  fileBase = base;
  activeGithubRepo = repo;
  linkDepth = 0;
  try {
    html = renderer(fileLinks).parse(md, { async: false });
  } catch {
    html = `<pre>${escapeHtml(md)}</pre>`;
  } finally {
    fileBase = undefined;
    activeGithubRepo = undefined;
  }
  // Only web links survive sanitisation; relative, file:, mailto: and custom-scheme hrefs are
  // stripped, matching the main-process app:openExternal handler which only opens http(s).
  // `data-file` is the separate, workspace-scoped channel the Files panel opens.
  const clean = sanitizeRichHtml(html, {
    ADD_ATTR: ['target', 'rel', 'data-copy', 'data-file', 'data-line', 'role', 'tabindex'],
    // Beside the layout and SVG attributes sanitize-rich.ts waives the URI check for: the narrowed
    // ALLOWED_URI_REGEXP would drop these three too, and none of them is a URI.
    ADD_URI_SAFE_ATTR: ['tabindex', 'target', 'rel'],
    // Transcript link kinds are assigned by the UI after sanitization, never supplied by Markdown.
    FORBID_ATTR: ['data-link-kind'],
    FORBID_TAGS: ['style', 'iframe', 'object', 'embed', 'form', 'input'],
    ALLOWED_URI_REGEXP: /^https?:\/\//i
  }, idScope);
  if (key !== undefined) {
    const bytes = (key.length + clean.length) * 2;
    if (bytes <= CACHE_MAX_BYTES) {
      while (cache.size >= CACHE_MAX_ENTRIES || cacheBytes + bytes > CACHE_MAX_BYTES) {
        const oldest = cache.entries().next().value;
        if (!oldest) break;
        cache.delete(oldest[0]);
        cacheBytes -= oldest[1].bytes;
      }
      cache.set(key, { html: clean, bytes });
      cacheBytes += bytes;
    }
  }
  return clean;
}

/**
 * Delegated handlers for copy buttons, file references and links inside rendered markdown.
 * Every anchor click is intercepted: http(s) links open in the system browser, file references go
 * to `openFile` when the caller supplied one, and anything else is ignored so the app window never
 * navigates away from the renderer page. Mermaid, chart and html-preview code blocks under `root`
 * are drawn as visual cards (`mermaid-diagrams.ts`, `visual-blocks.ts`).
 */
export function installMarkdownHandlers(root: HTMLElement, openExternal: (url: string) => void, openFile?: (path: string, line?: number) => void): () => void {
  const activate = (el: HTMLElement | null): boolean => {
    const p = el?.getAttribute('data-file');
    if (!p || !openFile) return false;
    const line = Number(el?.getAttribute('data-line'));
    openFile(p, Number.isInteger(line) && line > 0 ? line : undefined);
    return true;
  };
  /** The file reference a click or key landed in; a link's own target wins over anything nested in its text. */
  const fileRefAt = (target: HTMLElement | null): HTMLElement | null =>
    (target?.closest?.('a[data-file]') ?? target?.closest?.('[data-file]')) as HTMLElement | null;
  const onClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    const copyBtn = target.closest('[data-copy]') as HTMLButtonElement | null;
    if (copyBtn) {
      const code = copyBtn.closest('.codeblock')?.querySelector('code');
      if (code) {
        void navigator.clipboard.writeText(code.textContent ?? '');
        copyBtn.textContent = 'Copied';
        setTimeout(() => (copyBtn.textContent = 'Copy'), 1200);
      }
      e.preventDefault();
      return;
    }
    const ref = fileRefAt(target);
    if (ref) {
      e.preventDefault();
      activate(ref);
      return;
    }
    const a = target.closest('a') as HTMLAnchorElement | null;
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') ?? '';
    if (/^https?:\/\//i.test(href)) openExternal(href);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const el = fileRefAt(e.target as HTMLElement | null);
    if (!el) return;
    e.preventDefault();
    activate(el);
  };
  const onAuxClick = (e: MouseEvent) => {
    if ((e.target as HTMLElement).closest('a, [data-file]')) e.preventDefault();
  };
  root.addEventListener('click', onClick);
  root.addEventListener('auxclick', onAuxClick);
  if (openFile) root.addEventListener('keydown', onKeyDown);
  const stopDiagrams = installMermaidDiagrams(root);
  const stopVisuals = installVisualBlocks(root, openExternal);
  return () => {
    stopDiagrams();
    stopVisuals();
    root.removeEventListener('click', onClick);
    root.removeEventListener('auxclick', onAuxClick);
    root.removeEventListener('keydown', onKeyDown);
  };
}
