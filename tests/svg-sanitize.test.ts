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
    expect(attributes(html)).toEqual(attributes(CHART));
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
    'url(https://evil.test/unclosed'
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
