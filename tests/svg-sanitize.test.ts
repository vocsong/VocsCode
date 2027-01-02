/** @vitest-environment jsdom */
/**
 * Inline SVG through both rich-markup sanitizers: raw HTML in Markdown and ```html-preview. The URI
 * allowlist must judge link targets only, never geometry or colours, and paint may only reference
 * an id in the same document.
 */
import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/renderer/src/markdown';
import { previewDocument, sanitizePreview } from '../src/renderer/src/visual-blocks';

const PATHS: Array<[string, (source: string) => string]> = [
  ['renderMarkdown', (source) => renderMarkdown(source, { cache: false })],
  ['sanitizePreview', (source) => sanitizePreview(source).body],
  ['previewDocument', previewDocument]
];

const CHART = [
  '<svg viewBox="0 0 320 160" width="320" height="160" preserveAspectRatio="xMidYMid meet" role="img">',
  '<defs><linearGradient id="fade" x1="0" y1="0" x2="0" y2="1" gradientUnits="userSpaceOnUse" gradientTransform="rotate(5)"><stop offset="50%" stop-color="#1baf7a" stop-opacity="0.4"/></linearGradient>',
  '<marker id="tip" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto"><path d="M0 0L6 3L0 6z"/></marker><clipPath id="box" clipPathUnits="userSpaceOnUse"><rect width="300" height="140"/></clipPath></defs>',
  '<rect x="10" y="20" width="40" height="90" rx="4" fill="#2a78d6" opacity="0.9"/>',
  '<path d="M10 80 L60 40" fill="none" stroke="#e5484d" stroke-width="2" stroke-dasharray="4 2" stroke-linecap="round" marker-end="url(#tip)"/>',
  '<polyline points="0,40 20,30 40,35" stroke="rgb(1, 2, 3)" transform="translate(4 5)" clip-path="url(#box)"/>',
  '<circle cx="50" cy="60" r="7" fill="url(#fade) #fff"/>',
  '<text x="30" y="150" dx="2" text-anchor="middle" dominant-baseline="middle" font-size="12" font-weight="600">Mon</text>',
  '</svg>'
].join('\n');

function draw(html: string): (selector: string) => Element {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return (selector) => {
    const el = doc.querySelector(selector);
    if (!el) throw new Error(`no ${selector} in ${html}`);
    return el;
  };
}

/** Every attribute of every SVG element, so one dropped attribute names itself in the diff. */
function attributes(html: string): string[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return [...doc.querySelectorAll('svg, svg *')].flatMap((el) => [...el.attributes].map((a) => `${el.localName} ${a.name}=${a.value}`)).sort();
}

describe.each(PATHS)('inline SVG through %s', (_name, clean) => {
  it('keeps geometry, paint and text attributes', () => {
    const html = clean(CHART);
    expect(attributes(html).map((a) => a.replace(/-r[0-9a-f]+(?=$|\))/, ''))).toEqual(attributes(CHART));
    // Attribute names are case-sensitive in SVG: viewbox would not scale anything.
    expect(html).toContain('viewBox="0 0 320 160"');
    expect(html).toContain('gradientUnits="userSpaceOnUse"');
  });

  it('keeps HTML table and size attributes', () => {
    const html = clean('<table align="center"><tr><td colspan="2" rowspan="3" width="40">a</td></tr></table>');
    expect(html).toContain('<table align="center">');
    expect(html).toContain('<td colspan="2" rowspan="3" width="40">');
  });

  it('removes script links, handlers and remote images', () => {
    const html = clean(
      '<svg onclick="alert(1)" viewBox="0 0 9 9"><a href="javascript:alert(1)"><text x="1">go</text></a><a xlink:href="javascript:alert(2)"><text>x</text></a>' +
        '<filter id="f"><feImage href="https://evil.test/c.png"/><feImage xlink:href="https://evil.test/d.png"/></filter>' +
        '<rect width="4" onmouseover="alert(1)"/><image href="https://evil.test/a.png" width="4"/><image xlink:href="https://evil.test/b.png"/><script>alert(3)</script></svg>'
    );
    expect(html).not.toMatch(/javascript:|onclick|onmouseover|evil\.test|<script/i);
    expect(html).toContain('viewBox="0 0 9 9"');
  });

  it.each([
    'url(https://evil.test/p.svg#a)',
    'url("https://evil.test/p.svg#a")',
    "URL( '//evil.test/p.svg#a' )",
    'url(data:image/svg+xml,evil.test)',
    'url(evil.test/p.svg#a)',
    'url(#ok) url(https://evil.test/p.svg#a)',
    'u\\72l(https://evil.test/p.svg#a)',
    'image-set("https://evil.test/p.png" 1x)',
    'url(https://evil.test/unclosed',
    // CSS reads neither as whitespace, so the page would request `%C2%A0#a` from its own origin.
    'url(\u00a0#a)',
    'url(\u3000"#a")'
  ])('removes paint that reaches outside the document: %s', (value) => {
    for (const name of ['fill', 'stroke', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end']) {
      const rect = draw(clean(`<svg><rect ${name}="${value.replace(/"/g, '&quot;')}" width="5"/></svg>`))('rect');
      expect(rect.getAttribute(name), name).toBeNull();
      expect(rect.getAttribute('width')).toBe('5');
    }
  });

  it('keeps local paint references, quoted or not', () => {
    const rect = draw(clean(`<svg><rect fill="url('#a')" mask="url(#b)" filter="url( #c ) blur(2px)" stroke="var(--accent)"/></svg>`))('rect');
    expect([...rect.attributes].map((a) => a.name).sort()).toEqual(['fill', 'filter', 'mask', 'stroke']);
  });

  it('does not extend to animation or URL-bearing attributes', () => {
    const html = clean('<svg><animateTransform attributeName="transform" values="0;9" dur="1s" repeatCount="indefinite"/></svg><table background="evil.test/x.png"><tr><td>a</td></tr></table>');
    expect(html).not.toMatch(/attributeName|values=|dur=|repeatCount|evil\.test/i);
  });
});

describe('Markdown layout attributes', () => {
  it('keeps a table column alignment and an ordered list start', () => {
    expect(renderMarkdown('| n |\n| --: |\n| 1 |')).toContain('<td align="right">');
    expect(renderMarkdown('3. three\n4. four')).toContain('<ol start="3">');
  });
});

describe('SVG ids in Markdown', () => {
  const REFS = ['fill', 'stroke', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end'];
  const reply = (color: string) => [
    '<h2 id="intro" aria-describedby="note">Intro</h2>',
    `<svg id="chart" aria-labelledby="chart-name  intro"><title id="chart-name">${color}</title><linearGradient id="grad"><stop stop-color="${color}"/></linearGradient>`,
    `<rect ${REFS.map((name) => `${name}="url(#grad)"`).join(' ')}/><circle fill="url('#grad') #fff" style="fill:url(#grad);stroke:url(&quot;#grad&quot;)"/><path fill="url(#elsewhere)"/><text>#grad url(#grad)</text></svg>`,
    '<p id="note" style="clip-path:url(#grad)">n</p>'
  ].join('\n');
  const mount = (html: string) => {
    const el = document.createElement('div');
    el.innerHTML = html;
    return el;
  };

  it('keeps every reference inside its own reply', () => {
    const a = mount(renderMarkdown(reply('red'), { cache: false }));
    const b = mount(renderMarkdown(reply('blue'), { cache: false }));
    const id = a.querySelector('linearGradient')!.id;
    expect(b.querySelector('linearGradient')!.id).not.toBe(id);
    for (const name of REFS) expect(a.querySelector('rect')!.getAttribute(name), name).toBe(`url(#${id})`);
    expect(a.querySelector('circle')!.getAttribute('fill')).toBe(`url('#${id}') #fff`);
    expect(a.querySelector('circle')!.getAttribute('style')).toBe(`fill:url(#${id});stroke:url("#${id}")`);
    expect(a.querySelector('p')!.getAttribute('style')).toBe(`clip-path:url(#${id})`);
    // A name the reply does not define cannot reach a drawing elsewhere on the page either.
    expect(a.querySelector('path')!.getAttribute('fill')).not.toBe('url(#elsewhere)');
    expect(a.querySelector('text')!.textContent).toBe('#grad url(#grad)');
  });

  it('renames id lists with the SVG ids they name, and leaves HTML ids alone', () => {
    const a = mount(renderMarkdown(reply('red'), { cache: false }));
    expect(a.querySelector('svg')!.getAttribute('aria-labelledby')).toBe(`${a.querySelector('title')!.id} intro`);
    expect(a.querySelector('title')!.id).not.toBe('chart-name');
    expect(a.querySelector('h2')!.id).toBe('intro');
    expect(a.querySelector('h2')!.getAttribute('aria-describedby')).toBe('note');
    expect(a.querySelector('p')!.id).toBe('note');
  });

  it('gives the same message the same ids while it streams, and twin messages their own', () => {
    const text = reply('red');
    const render = (md: string, idScope: string, cache = false) => renderMarkdown(md, { idScope, cache });
    expect(render(text, 's:1', true)).toBe(render(text, 's:1'));
    const grad = (html: string) => mount(html).querySelector('linearGradient')!.id;
    expect(grad(render(`${text}\n\nMore.`, 's:1'))).toBe(grad(render(text, 's:1')));
    expect(grad(render(text, 's:2', true))).not.toBe(grad(render(text, 's:1', true)));
  });

  it('leaves a preview’s ids as written: its frame is its own document', () => {
    expect(sanitizePreview(reply('red')).body).toContain('fill="url(#grad)"');
  });
});
