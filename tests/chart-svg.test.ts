/**
 * ```chart specs → SVG figures (chart-svg.ts). The spec is untrusted model output: it is validated
 * field by field, every label is escaped, and colors only ever come from theme classes.
 */
import { describe, expect, it } from 'vitest';
import { formatValue, niceTicks, parseChartSpec, renderChart, tickDigits } from '../src/renderer/src/chart-svg';

const spec = (o: object) => JSON.stringify(o);
const drawn = (source: string) => {
  const result = renderChart(source);
  if ('error' in result) throw new Error(result.error);
  return result.html;
};

describe('chart spec validation', () => {
  it.each([
    ['not json', 'Not valid JSON'],
    ['[1,2]', 'JSON object'],
    [spec({ type: 'radar', x: ['a'], series: [{ data: [1] }] }), '"type" must be one of'],
    [spec({ type: 'bar', x: ['a'], series: [] }), 'non-empty array'],
    [spec({ type: 'bar', series: [{ data: [1] }] }), '"x" must list'],
    [spec({ type: 'bar', x: ['a'], series: [{ data: ['1'] }] }), 'must be numbers'],
    [spec({ type: 'scatter', series: [{ data: [1, 2] }] }), '[x, y] number pairs'],
    [spec({ type: 'bar', x: ['a'], series: Array.from({ length: 7 }, () => ({ data: [1] })) }), 'At most 6 series'],
    [spec({ type: 'pie', x: ['a', 'b'], series: [{ data: [0, -1] }] }), 'positive value']
  ])('rejects %s', (source, message) => {
    const result = renderChart(source);
    expect('error' in result && result.error).toContain(message);
  });

  it('keeps only known fields, defaults series names and accepts null gaps', () => {
    const parsed = parseChartSpec(spec({ type: 'line', x: ['a', 'b'], series: [{ data: [1, null] }], color: 'red', onclick: 'x' }));
    expect(parsed).toEqual({ type: 'line', x: ['a', 'b'], series: [{ name: 'Series 1', data: [1, null] }] });
  });
});

describe('chart drawing', () => {
  it('draws a grouped bar per value with theme color classes, hover values and a legend', () => {
    const html = drawn(spec({ type: 'bar', title: 'Build time', x: ['cold', 'warm'], unit: 's', series: [{ name: 'Before', data: [40, 12] }, { name: 'After', data: [22, 6] }] }));
    expect(html.match(/<rect /g)).toHaveLength(4);
    expect(html).toContain('class="vchart-s1"');
    expect(html).toContain('class="vchart-s2"');
    expect(html).toContain('<title>Before · cold: 40 s</title>');
    expect(html).toContain('<figcaption class="vchart-title">Build time</figcaption>');
    expect(html).toContain('vchart-legend');
    // No color from the spec ever reaches the markup.
    expect(html).not.toMatch(/fill="#|style=/);
  });

  it('stacks bars on top of each other when asked', () => {
    const html = drawn(spec({ type: 'bar', stacked: true, x: ['a'], series: [{ name: 'p', data: [2] }, { name: 'q', data: [3] }] }));
    const ys = [...html.matchAll(/<rect class="vchart-s\d" x="([\d.]+)" y="([\d.]+)"/g)];
    expect(ys).toHaveLength(2);
    // Same column, the second sits above the first.
    expect(ys[0][1]).toBe(ys[1][1]);
    expect(Number(ys[1][2])).toBeLessThan(Number(ys[0][2]));
  });

  it('draws lines and areas with a dot per point, splitting at null gaps', () => {
    const line = drawn(spec({ type: 'line', x: ['a', 'b', 'c', 'd'], series: [{ name: 's', data: [1, 2, null, 4] }] }));
    expect(line.match(/<polyline /g)).toHaveLength(2);
    expect(line.match(/vchart-dot/g)).toHaveLength(3);
    const area = drawn(spec({ type: 'area', stacked: true, x: ['a', 'b'], series: [{ name: 'p', data: [1, 1] }, { name: 'q', data: [2, 2] }] }));
    expect(area.match(/<polygon /g)).toHaveLength(2);
    expect(area.match(/vchart-dot/g)).toHaveLength(4);
  });

  it('draws scatter points from [x, y] pairs and always shows its legend', () => {
    const html = drawn(spec({ type: 'scatter', series: [{ name: 'runs', data: [[1, 2], [3, 4]] }] }));
    expect(html.match(/<circle /g)).toHaveLength(2);
    expect(html).toContain('vchart-legend');
  });

  it('draws pie slices with percentages and folds a seventh category into Other', () => {
    const html = drawn(spec({ type: 'pie', x: ['a', 'b'], series: [{ data: [1, 3] }] }));
    expect(html.match(/<path /g)).toHaveLength(2);
    expect(html).toContain('<b>75%</b>');
    const many = drawn(spec({ type: 'donut', x: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], series: [{ data: [7, 6, 5, 4, 3, 2, 1] }] }));
    expect(many.match(/<path /g)).toHaveLength(6);
    expect(many).toContain('vchart-other');
    expect(many).toContain('>Other');
    // Donut slices are rings (an inner arc back), and the centre shows the total.
    expect(many).toMatch(/A62,62 0 0 0/);
    expect(many).toContain('<text class="vchart-total"');
  });

  it('escapes every label so a spec cannot inject markup', () => {
    const html = drawn(spec({ type: 'bar', title: '<img src=x onerror=alert(1)>', x: ['<script>'], series: [{ name: '"><svg onload=1>', data: [1] }] }));
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<svg onload');
    expect(html).toContain('&lt;img src=x');
  });
});

describe('chart width', () => {
  const bars = spec({ type: 'bar', x: Array.from({ length: 24 }, (_, i) => `h${i}`), series: [{ name: 's', data: Array.from({ length: 24 }, (_, i) => i) }] });

  it('draws at the width it will be shown at, clamped to a readable range', () => {
    expect(drawn(bars)).toContain('viewBox="0 0 640 300"');
    expect(renderChart(bars, 333.6)).toMatchObject({ html: expect.stringContaining('viewBox="0 0 334 300"') });
    expect(renderChart(bars, 40)).toMatchObject({ html: expect.stringContaining('viewBox="0 0 200 300"') });
    expect(renderChart(bars, 0)).toMatchObject({ html: expect.stringContaining('viewBox="0 0 640 300"') });
  });

  it('thins category labels to the room a narrow chart has', () => {
    const labels = (html: string) => (html.match(/>h\d+<\/text>/g) ?? []).length;
    const wide = renderChart(bars, 1400);
    const narrow = renderChart(bars, 300);
    if ('error' in wide || 'error' in narrow) throw new Error('not drawn');
    expect(labels(wide.html)).toBeGreaterThan(labels(narrow.html));
    expect(labels(narrow.html)).toBeLessThanOrEqual(4);
  });
});

describe('axis helpers', () => {
  it('rounds ticks and spans the data', () => {
    expect(niceTicks(0, 87)).toEqual([0, 20, 40, 60, 80, 100]);
    expect(niceTicks(-5, 5)).toEqual([-6, -4, -2, 0, 2, 4, 6]);
    expect(niceTicks(3, 3)).toEqual([0, 1, 2, 3]);
  });

  it('terminates on a span finer than floating point resolves at that magnitude', () => {
    // A step of 0.5 does not advance 1e16, so an accumulating loop would never end.
    expect(niceTicks(10_000_000_000_000_000, 10_000_000_000_000_002)).toEqual([10_000_000_000_000_000, 10_000_000_000_000_002]);
    const html = drawn(spec({ type: 'line', x: ['a', 'b'], series: [{ name: 's', data: [10_000_000_000_000_000, 10_000_000_000_000_002] }] }));
    expect(html).toContain('<polyline');
  });

  it('keeps fractional ticks and values instead of rounding them to zero', () => {
    expect(niceTicks(0, 0.002)).toEqual([0, 0.0005, 0.001, 0.0015, 0.002]);
    const html = drawn(spec({ type: 'bar', unit: 's', x: ['before', 'after'], series: [{ name: 't', data: [0.001, 0.002] }] }));
    expect(html).toContain('<title>t · before: 0.001 s</title>');
    const heights = [...html.matchAll(/<rect class="vchart-s1"[^>]* height="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(heights[1]).toBeGreaterThan(heights[0] * 1.9);
  });

  it('formats compact values with units', () => {
    expect(formatValue(12_500)).toBe('12.5k');
    expect(formatValue(2_000_000, '$')).toBe('$2M');
    expect(formatValue(42, '%')).toBe('42%');
    expect(formatValue(3.14159, 'ms')).toBe('3.142 ms');
    expect(formatValue(1234)).toBe('1234');
    expect(formatValue(0.00123)).toBe('0.00123');
    // Distinct benchmark values keep distinct labels.
    expect(formatValue(100.1, 'ms')).toBe('100.1 ms');
    expect(formatValue(100.4, 'ms')).toBe('100.4 ms');
  });
});

describe('stacked areas with mixed signs', () => {
  it('stacks a negative series down from zero, not down from the positive total', () => {
    const html = drawn(spec({ type: 'area', stacked: true, x: ['a', 'b'], series: [{ name: 'up', data: [10, 10] }, { name: 'down', data: [-4, -4] }] }));
    const zero = Number(/<line class="vchart-zero"[^>]* y1="([\d.]+)"/.exec(html)?.[1]);
    const down = /<polygon class="vchart-s2 vchart-area" points="([^"]+)"/.exec(html)?.[1] ?? '';
    const ys = down.split(' ').map((p) => Number(p.split(',')[1]));
    expect(Number.isFinite(zero)).toBe(true);
    // SVG y grows downwards: every point of the negative band sits on or below the zero line.
    for (const y of ys) expect(y).toBeGreaterThanOrEqual(zero - 0.01);
  });

  it('keeps a negative series with a zero in it on the negative stack (no spike above zero)', () => {
    const html = drawn(spec({ type: 'area', stacked: true, x: ['a', 'b', 'c'], series: [{ name: 'p', data: [10, 10, 10] }, { name: 'n', data: [-10, -10, -10] }, { name: 'm', data: [-2, 0, -2] }] }));
    const zero = Number(/<line class="vchart-zero"[^>]* y1="([\d.]+)"/.exec(html)?.[1]);
    const band = /<polygon class="vchart-s3 vchart-area" points="([^"]+)"/.exec(html)?.[1] ?? '';
    for (const y of band.split(' ').map((p) => Number(p.split(',')[1]))) expect(y).toBeGreaterThanOrEqual(zero - 0.01);
  });

  it('stacks a series that changes sign on both sides, breaking its band instead of crossing another', () => {
    // q is +4 at a (on top of p: 10..14) and -4 at b (below zero: 0..-4).
    const html = drawn(spec({ type: 'area', stacked: true, x: ['a', 'b'], series: [{ name: 'p', data: [10, 10] }, { name: 'q', data: [4, -4] }] }));
    const ticks = [...html.matchAll(/text-anchor="end">(-?[\d.]+)<\/text>/g)].map((m) => Number(m[1]));
    expect(Math.max(...ticks)).toBeGreaterThanOrEqual(14);
    expect(Math.min(...ticks)).toBeLessThanOrEqual(-4);
    // Two one-point segments for q (no band joins 10..14 to 0..-4), so no q polygon spans both.
    expect(html.match(/<polygon class="vchart-s2 vchart-area"/g)).toHaveLength(2);
    const zero = Number(/<line class="vchart-zero"[^>]* y1="([\d.]+)"/.exec(html)?.[1]);
    const dots = [...html.matchAll(/<circle class="vchart-s2 vchart-dot" cx="[\d.]+" cy="([\d.]+)"/g)].map((m) => Number(m[1]));
    expect(dots[0]).toBeLessThan(zero);
    expect(dots[1]).toBeGreaterThan(zero);
  });

  it('labels close ticks distinctly and keeps six digits in hover values', () => {
    const html = drawn(spec({ type: 'line', unit: 'ms', x: ['a', 'b'], series: [{ name: 's', data: [100.11, 100.14] }] }));
    const labels = [...html.matchAll(/text-anchor="end">([^<]+)<\/text>/g)].map((m) => m[1]);
    expect(new Set(labels).size).toBe(labels.length);
    expect(html).toContain('<title>s · a: 100.11 ms</title>');
    expect(html).toContain('<title>s · b: 100.14 ms</title>');
    expect(tickDigits([100.11, 100.12, 100.13])).toBe(5);
    expect(tickDigits([0, 20, 40])).toBe(4);
  });
});
