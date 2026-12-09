/** @vitest-environment jsdom */
/**
 * ```chart and ```html-preview blocks become visual cards through the production Markdown renderer
 * and handlers (visual-blocks.ts). jsdom does not load `srcdoc` frames, so the preview's isolation
 * is checked on the frame it builds; `e2e.transcript` shows a real preview in Electron.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), render: vi.fn() } }));

const disposers: Array<() => void> = [];

async function setup() {
  const { renderMarkdown, installMarkdownHandlers } = await import('../src/renderer/src/markdown');
  const root = document.createElement('div');
  document.body.append(root);
  const openExternal = vi.fn();
  disposers.push(installMarkdownHandlers(root, openExternal));
  const mount = (md: string, className = 'md') => {
    root.innerHTML = `<div class="${className}">${renderMarkdown(md)}</div>`;
    return root.firstElementChild as HTMLElement;
  };
  return { root, mount, openExternal };
}

const settle = async () => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const CHART = '```chart\n{"type":"bar","title":"Tests","x":["unit","e2e"],"series":[{"name":"passed","data":[120,14]}]}\n```';
const PREVIEW = '```html-preview\n<style>.card{color:var(--accent)}</style><div class="card" onclick="alert(1)">Hi<script>window.pwned=1</script><iframe src="https://evil.test"></iframe><img src="https://evil.test/beacon.png"><a href="https://example.com">site</a></div>\n```';

beforeEach(() => {
  vi.resetModules();
  document.documentElement.setAttribute('data-scheme', 'light');
  document.documentElement.setAttribute('data-palette', 'default');
});

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  document.body.innerHTML = '';
});

describe('chart blocks', () => {
  it('draws a chart card with a Chart/Code toggle and keeps the source for Copy', async () => {
    const { root, mount } = await setup();
    mount(`Results:\n\n${CHART}`);
    await settle();
    const block = root.querySelector<HTMLElement>('.codeblock')!;
    expect(block.dataset.visual).toBe('rendered');
    expect(block.classList.contains('codeblock-visual')).toBe(true);
    expect(block.querySelector('.codeblock-lang')!.textContent).toBe('Chart');
    expect(block.querySelectorAll('.codeblock-diagram svg rect')).toHaveLength(2);
    expect(block.querySelector('pre code')!.textContent).toContain('"type":"bar"');
    expect(block.dataset.view).toBe('diagram');

    const toggle = block.querySelector<HTMLButtonElement>('[data-visual-toggle]')!;
    expect(toggle.textContent).toBe('Code');
    toggle.click();
    expect(block.dataset.view).toBe('code');
    expect(toggle.textContent).toBe('Chart');
  });

  it('leaves a bad spec as code with a note naming the problem', async () => {
    const { root, mount } = await setup();
    mount('```chart\n{"type":"bar"}\n```');
    await settle();
    const block = root.querySelector<HTMLElement>('.codeblock')!;
    expect(block.dataset.visual).toBe('error');
    expect(block.querySelector('.codeblock-diagram')).toBeNull();
    const note = block.querySelector<HTMLElement>('.codeblock-note')!;
    expect(note.textContent).toBe('Chart could not be drawn');
    expect(note.title).toContain('series');
  });

  it('waits for a streaming reply to finish before drawing', async () => {
    const { root, mount } = await setup();
    const md = mount(CHART, 'md streaming');
    await settle();
    expect(root.querySelector('.codeblock-diagram')).toBeNull();
    md.classList.remove('streaming');
    await settle();
    expect(root.querySelector('.codeblock-diagram svg')).not.toBeNull();
  });

  it('gives an expanded Mermaid copy fresh SVG ids, so its references cannot resolve into the hidden original', async () => {
    const { openExpanded, markVisual } = await import('../src/renderer/src/visual-blocks');
    const block = document.createElement('div');
    block.className = 'codeblock';
    block.innerHTML = '<div class="codeblock-bar"><span class="codeblock-lang">mermaid</span><button data-copy>Copy</button></div><div class="codeblock-diagram"><svg id="vocs-mermaid-7"><defs><marker id="vocs-mermaid-7_arrow"></marker></defs><path marker-end="url(#vocs-mermaid-7_arrow)"></path></svg></div><pre><code class="lang-mermaid">flowchart LR</code></pre>';
    document.body.append(block);
    markVisual(block, 'diagram');
    const dialog = openExpanded(block, () => undefined)!;
    const copy = dialog.querySelector('svg')!;
    expect(copy.id).not.toBe('vocs-mermaid-7');
    expect(copy.id.startsWith('vocs-mermaid-7')).toBe(true);
    expect(copy.querySelector('path')!.getAttribute('marker-end')).toBe(`url(#${copy.querySelector('marker')!.id})`);
    expect(document.querySelectorAll('#vocs-mermaid-7_arrow')).toHaveLength(1);
  });

  it('renames unprefixed ids and their style and href references, and never label text', async () => {
    const { openExpanded, markVisual } = await import('../src/renderer/src/visual-blocks');
    const block = document.createElement('div');
    block.className = 'codeblock';
    block.innerHTML =
      '<div class="codeblock-bar"><span class="codeblock-lang">mermaid</span><button data-copy>Copy</button></div>' +
      '<div class="codeblock-diagram"><svg id="m9"><style>#m9 .actor{fill:red}</style><g id="actor0"></g><use href="#actor0"></use><text>m9 and #actor0</text></svg></div><pre><code class="lang-mermaid">sequenceDiagram</code></pre>';
    document.body.append(block);
    markVisual(block, 'diagram');
    const copy = openExpanded(block, () => undefined)!.querySelector('svg')!;
    const actor = copy.querySelector('g')!.id;
    expect(actor).not.toBe('actor0');
    expect(copy.querySelector('use')!.getAttribute('href')).toBe(`#${actor}`);
    expect(copy.querySelector('style')!.textContent).toBe(`#${copy.id} .actor{fill:red}`);
    expect(copy.querySelector('text')!.textContent).toBe('m9 and #actor0');
  });

  it('renames bare-id accessibility references with the ids they point at', async () => {
    const { openExpanded, markVisual } = await import('../src/renderer/src/visual-blocks');
    const block = document.createElement('div');
    block.className = 'codeblock';
    block.innerHTML =
      '<div class="codeblock-bar"><span class="codeblock-lang">mermaid</span><button data-copy>Copy</button></div>' +
      '<div class="codeblock-diagram"><svg id="m3" aria-labelledby="chart-title-m3" aria-describedby="chart-desc-m3"><title id="chart-title-m3">T</title><desc id="chart-desc-m3">D</desc></svg></div><pre><code class="lang-mermaid">flowchart</code></pre>';
    document.body.append(block);
    markVisual(block, 'diagram');
    const copy = openExpanded(block, () => undefined)!.querySelector('svg')!;
    expect(copy.getAttribute('aria-labelledby')).toBe(copy.querySelector('title')!.id);
    expect(copy.getAttribute('aria-describedby')).toBe(copy.querySelector('desc')!.id);
    expect(copy.querySelector('title')!.id).not.toBe('chart-title-m3');
  });

  it('keeps redrawing existing charts on resize after the handlers are reinstalled on the same root', async () => {
    const observed: Element[] = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe(el: Element) {
        observed.push(el);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const { renderMarkdown, installMarkdownHandlers } = await import('../src/renderer/src/markdown');
      const root = document.createElement('div');
      document.body.append(root);
      root.innerHTML = `<div class="md">${renderMarkdown(CHART)}</div>`;
      const first = installMarkdownHandlers(root, () => undefined);
      await settle();
      const view = root.querySelector('.codeblock-diagram')!;
      first();
      observed.length = 0;
      disposers.push(installMarkdownHandlers(root, () => undefined));
      await settle();
      expect(observed).toContain(view);
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('opens an enlarged copy in a dialog and removes it on Close', async () => {
    const { root, mount } = await setup();
    mount(CHART);
    await settle();
    root.querySelector<HTMLButtonElement>('[data-visual-expand]')!.click();
    const dialog = document.querySelector<HTMLDialogElement>('dialog.visual-dialog')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelectorAll('svg rect')).toHaveLength(2);
    dialog.querySelector<HTMLButtonElement>('[data-visual-close]')!.click();
    expect(document.querySelector('dialog.visual-dialog')).toBeNull();
  });
});

describe('html-preview blocks', () => {
  it('frames sanitized markup in a script-less sandbox with its own deny-all CSP', async () => {
    const { root, mount } = await setup();
    mount(PREVIEW);
    await settle();
    const block = root.querySelector<HTMLElement>('.codeblock')!;
    expect(block.dataset.visual).toBe('rendered');
    expect(block.querySelector('.codeblock-lang')!.textContent).toBe('Preview');
    const frame = block.querySelector<HTMLIFrameElement>('iframe.visual-preview')!;
    // allow-same-origin alone: no scripts, forms, popups or top navigation.
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    const doc = frame.getAttribute('srcdoc')!;
    expect(doc).toContain(`content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"`);
    expect(doc).toContain('.card{color:var(--accent)}');
    expect(doc).toContain('class="card"');
    expect(doc).not.toMatch(/<script|onclick|<iframe|evil\.test\/beacon/);
    expect(doc).toContain('href="https://example.com"');
  });

  it('draws task-list items with their done state instead of stripped checkboxes', async () => {
    const { renderMarkdown } = await import('../src/renderer/src/markdown');
    const html = renderMarkdown('- [x] Done\n- [ ] Pending');
    expect(html).toContain('<span class="md-task md-task-done" role="img" aria-label="Done"></span>');
    expect(html).toContain('<span class="md-task" role="img" aria-label="Not done"></span>');
    expect(html).not.toContain('<input');
  });

  it('leaves a plain html block as a code sample', async () => {
    const { root, mount } = await setup();
    mount('```html\n<div>markup</div>\n```');
    await settle();
    const block = root.querySelector<HTMLElement>('.codeblock')!;
    expect(block.dataset.visual).toBeUndefined();
    expect(block.querySelector('iframe')).toBeNull();
    expect(block.querySelector('.codeblock-lang')!.textContent).toBe('html');
  });

  it('keeps <style> and the body class from a full document', async () => {
    const { sanitizePreview, previewDocument } = await import('../src/renderer/src/visual-blocks');
    const source = '<!doctype html><html><head><title>x</title><style>body.mockup h1{color:red}</style><script>1</script></head><body class="mockup" onload="x()"><h1>Hi</h1></body></html>';
    expect(sanitizePreview(source)).toEqual({ head: '<style>body.mockup h1{color:red}</style>', body: '<h1>Hi</h1>', bodyAttrs: ' class="mockup"' });
    expect(previewDocument(source)).toContain('<body class="mockup"><h1>Hi</h1></body>');
  });

  it('leaves no way for a preview to navigate except an <a> the click handler routes', async () => {
    const { sanitizePreview } = await import('../src/renderer/src/visual-blocks');
    const { body } = sanitizePreview(
      '<img usemap="#m" src="data:image/png;base64,AAAA"><map name="m"><area href="http://localhost/" shape="rect" coords="0,0,9,9"></map>' +
        '<a href="https://example.com" target="_top">ok</a><svg><a href="https://example.com"><text>s</text></a><use href="#g"/><image href="https://evil.test/x.png"/></svg>'
    );
    expect(body).not.toMatch(/<area|<map|usemap|target=|evil\.test/);
    expect(body).toContain('<a href="https://example.com">ok</a>');
    expect(body).toContain('<svg><a href="https://example.com">');
  });

  it('keeps data: images in inline SVG and the body id of a full document', async () => {
    const { sanitizePreview } = await import('../src/renderer/src/visual-blocks');
    const png = 'data:image/png;base64,iVBORw0KGgo=';
    const { body, bodyAttrs } = sanitizePreview(`<html><body id="mockup"><svg><image href="${png}" width="4" height="4"></image></svg></body></html>`);
    expect(body).toContain(`href="${png}"`);
    expect(bodyAttrs).toBe(' id="mockup"');
  });

  it('routes a preview mounted by an earlier install to the current opener, and to none once disposed', async () => {
    const { renderMarkdown, installMarkdownHandlers } = await import('../src/renderer/src/markdown');
    const root = document.createElement('div');
    document.body.append(root);
    root.innerHTML = `<div class="md">${renderMarkdown(PREVIEW)}</div>`;
    const a = vi.fn();
    const b = vi.fn();
    installMarkdownHandlers(root, a)();
    await settle();
    const dispose = installMarkdownHandlers(root, b);
    await settle();
    const frame = root.querySelector<HTMLIFrameElement>('iframe.visual-preview')!;
    frame.contentDocument!.body.innerHTML = '<a href="https://example.com/x">x</a>';
    frame.dispatchEvent(new Event('load'));
    const click = () => frame.contentDocument!.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    click();
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledWith('https://example.com/x');
    // jsdom may fire its own load beside the dispatched one; only growth after dispose matters.
    const calls = b.mock.calls.length;
    dispose();
    click();
    expect(b).toHaveBeenCalledTimes(calls);
  });

  it('never lets an older install clear a newer one sharing the same opener', async () => {
    const { renderMarkdown, installMarkdownHandlers } = await import('../src/renderer/src/markdown');
    const root = document.createElement('div');
    document.body.append(root);
    root.innerHTML = `<div class="md">${renderMarkdown(PREVIEW)}</div>`;
    const open = vi.fn();
    const older = installMarkdownHandlers(root, open);
    await settle();
    disposers.push(installMarkdownHandlers(root, open));
    await settle();
    older();
    const frame = root.querySelector<HTMLIFrameElement>('iframe.visual-preview')!;
    frame.contentDocument!.body.innerHTML = '<a href="https://example.com/y">y</a>';
    frame.dispatchEvent(new Event('load'));
    frame.contentDocument!.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(open).toHaveBeenCalledWith('https://example.com/y');
  });

  it('stops fitting an inline preview once its install is disposed', async () => {
    // Every observer's callback, the chart observer's included (it reads its entries argument).
    const fits: Array<(entries: unknown[]) => void> = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(cb: (entries: unknown[]) => void) {
        fits.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const { renderMarkdown, installMarkdownHandlers } = await import('../src/renderer/src/markdown');
      const root = document.createElement('div');
      document.body.append(root);
      root.innerHTML = `<div class="md">${renderMarkdown(PREVIEW)}</div>`;
      const dispose = installMarkdownHandlers(root, () => undefined);
      await settle();
      const frame = root.querySelector<HTMLIFrameElement>('iframe.visual-preview')!;
      frame.dispatchEvent(new Event('load'));
      expect(frame.style.height).not.toBe('');
      dispose();
      frame.style.height = '';
      for (const fit of fits) fit([]);
      expect(frame.style.height).toBe('');
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('routes a preview link to the external opener and cancels its navigation', async () => {
    const { root, mount, openExternal } = await setup();
    mount(PREVIEW);
    await settle();
    const frame = root.querySelector<HTMLIFrameElement>('iframe.visual-preview')!;
    // jsdom does not load srcdoc: stand in for the loaded document, then fire the frame's load.
    const doc = frame.contentDocument!;
    doc.body.innerHTML = '<a href="https://example.com/docs"><b>Docs</b></a>';
    frame.dispatchEvent(new Event('load'));
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    doc.querySelector('b')!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs');
  });

  it('fills the Expand dialog with a fresh preview frame instead of fitting it to its content', async () => {
    const { root, mount } = await setup();
    mount(PREVIEW);
    await settle();
    root.querySelector<HTMLButtonElement>('[data-visual-expand]')!.click();
    const frame = document.querySelector<HTMLIFrameElement>('dialog.visual-dialog iframe.visual-preview')!;
    expect(frame.classList.contains('visual-preview-fill')).toBe(true);
    frame.contentDocument!.body.innerHTML = '<div style="min-height:100vh">tall</div>';
    frame.dispatchEvent(new Event('load'));
    expect(frame.style.height).toBe('');
  });

  it('keeps the Code view when a theme change frames the preview again', async () => {
    const { root, mount } = await setup();
    mount(PREVIEW);
    await settle();
    root.querySelector<HTMLButtonElement>('[data-visual-toggle]')!.click();
    expect(root.querySelector<HTMLElement>('.codeblock')!.dataset.view).toBe('code');
    document.documentElement.setAttribute('data-scheme', 'dark');
    await settle();
    expect(root.querySelector<HTMLElement>('.codeblock')!.dataset.view).toBe('code');
  });

  it('frames a preview again when the theme changes, so its tokens follow', async () => {
    const { root, mount } = await setup();
    mount(PREVIEW);
    await settle();
    const first = root.querySelector('iframe.visual-preview');
    document.documentElement.setAttribute('data-scheme', 'dark');
    await settle();
    const second = root.querySelector('iframe.visual-preview')!;
    expect(second).not.toBe(first);
    expect(second.getAttribute('srcdoc')).toContain('color-scheme:dark');
  });
});
