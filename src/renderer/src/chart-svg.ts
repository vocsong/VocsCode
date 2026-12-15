/**
 * Turns the JSON in a ```chart block into a themed SVG figure, with no charting library.
 *
 * The spec is deliberately small so an agent can write it from memory (see
 * `TRANSCRIPT_VISUALS_PROMPT`): a type, category labels, and up to six named series. Colors are
 * never taken from the spec: every mark carries a `vchart-sN` class that the stylesheet paints from
 * the theme's categorical `--chart-N` slots, so a chart follows palette and scheme changes without
 * being redrawn. Every text node is escaped here; the caller still sanitizes the result.
 */

export type ChartType = 'bar' | 'line' | 'area' | 'scatter' | 'pie' | 'donut';

export interface ChartSeries {
  name: string;
  /** Numbers aligned with `x`, or `[x, y]` pairs for scatter. */
  data: Array<number | null> | Array<[number, number]>;
}

export interface ChartSpec {
  type: ChartType;
  title?: string;
  x?: string[];
  series: ChartSeries[];
  stacked?: boolean;
  unit?: string;
  xLabel?: string;
  yLabel?: string;
}

export type ChartResult = { html: string; spec: ChartSpec } | { error: string };

const TYPES: readonly ChartType[] = ['bar', 'line', 'area', 'scatter', 'pie', 'donut'];
export const MAX_SERIES = 6;
const MAX_POINTS = 500;
/**
 * Charts are drawn at the width they will be shown at, so 11px text stays 11px: a fixed canvas
 * scaled into a narrow column would shrink the axis labels until they are unreadable.
 */
export const DEFAULT_CHART_WIDTH = 640;
const MIN_W = 200;
const MAX_W = 1400;
const H = 300;
const M = { top: 12, right: 16, bottom: 36, left: 52 };

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown, max = 120): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const r = (n: number) => Math.round(n * 100) / 100;

/** Validates untrusted block text into a spec, or names the first thing wrong with it. */
export function parseChartSpec(source: string): ChartSpec | { error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (e) {
    return { error: `Not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'A chart spec is a JSON object' };
  const o = raw as Record<string, unknown>;
  const type = o.type;
  if (typeof type !== 'string' || !TYPES.includes(type as ChartType)) return { error: `"type" must be one of ${TYPES.join(', ')}` };
  if (!Array.isArray(o.series) || !o.series.length) return { error: '"series" must be a non-empty array' };
  if (o.series.length > MAX_SERIES) return { error: `At most ${MAX_SERIES} series` };
  const scatter = type === 'scatter';
  const x = Array.isArray(o.x) ? o.x.map((v) => (typeof v === 'number' ? String(v) : (str(v, 40) ?? ''))) : undefined;
  if (!scatter && !x?.length) return { error: '"x" must list the category labels' };
  if (x && x.length > MAX_POINTS) return { error: `At most ${MAX_POINTS} points` };
  const series: ChartSeries[] = [];
  for (const [i, s] of o.series.entries()) {
    if (!s || typeof s !== 'object') return { error: `series[${i}] must be an object` };
    const so = s as Record<string, unknown>;
    if (!Array.isArray(so.data)) return { error: `series[${i}].data must be an array` };
    if (so.data.length > MAX_POINTS) return { error: `At most ${MAX_POINTS} points` };
    let data: ChartSeries['data'];
    if (scatter) {
      if (!so.data.every((p) => Array.isArray(p) && p.length === 2 && num(p[0]) && num(p[1]))) return { error: `series[${i}].data must be [x, y] number pairs` };
      data = so.data as Array<[number, number]>;
    } else {
      if (!so.data.every((v) => v === null || num(v))) return { error: `series[${i}].data must be numbers (or null for a gap)` };
      data = so.data as Array<number | null>;
    }
    series.push({ name: str(so.name, 60) ?? `Series ${i + 1}`, data });
  }
  return {
    type: type as ChartType,
    series,
    ...(x ? { x } : {}),
    ...(str(o.title) ? { title: str(o.title) } : {}),
    ...(o.stacked === true ? { stacked: true } : {}),
    ...(str(o.unit, 12) ? { unit: str(o.unit, 12) } : {}),
    ...(str(o.xLabel, 60) ? { xLabel: str(o.xLabel, 60) } : {}),
    ...(str(o.yLabel, 60) ? { yLabel: str(o.yLabel, 60) } : {})
  };
}

/** A value without floating-point noise (0.1 + 0.2 → 0.3), at any magnitude. */
const tidy = (n: number) => Number(n.toPrecision(12));
/** `digits` significant digits; whole numbers from 1000 up when only four are asked for. */
const short = (n: number, digits: number) => (digits <= 4 && Math.abs(n) >= 1000 ? Math.round(n) : Number(n.toPrecision(digits)));

/**
 * Compact number: 12500 → 12.5k, 100.4 → 100.4, 0.0015 → 0.0015. `digits` is the significant
 * digits kept (4 by default; hover values use 6 so close measurements stay distinct).
 */
export function formatValue(v: number, unit?: string, digits = 4): string {
  const a = Math.abs(v);
  const text = a >= 1e9 ? `${short(v / 1e9, digits)}B` : a >= 1e6 ? `${short(v / 1e6, digits)}M` : a >= 1e4 ? `${short(v / 1e3, digits)}k` : `${short(v, digits)}`;
  if (!unit) return text;
  return unit === '%' ? `${text}%` : unit.length === 1 && /[$£€¥]/.test(unit) ? `${unit}${text}` : `${text} ${unit}`;
}

/**
 * Evenly spaced round ticks covering [min, max]. Always terminates: ticks are computed by index,
 * never by accumulating a step, and a span finer than floating point can resolve at that magnitude
 * (1e16 vs 1e16 + 2) gets a plain two-tick domain instead of steps that would not advance.
 */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (min === max) {
    if (min === 0) return [0, 1];
    [min, max] = min > 0 ? [0, max] : [min, 0];
  }
  const span = max - min;
  const magnitude = Math.max(Math.abs(min), Math.abs(max));
  if (!(span > magnitude * 1e-9)) return [min, max];
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  const start = Math.floor(min / step) * step;
  const ticks: number[] = [];
  // step >= span / count, so the ticks reach max within count + 2; the bound only guards rounding.
  for (let k = 0; k <= count + 2; k++) {
    const t = tidy(start + step * k);
    ticks.push(t);
    if (t >= max) break;
  }
  return ticks;
}

/**
 * Significant digits that tell adjacent ticks apart: enough to show the step's last digit at the
 * largest tick's magnitude (ticks 100.11 and 100.12 need 5), never fewer than the default 4.
 */
export function tickDigits(ticks: number[]): number {
  const step = Math.abs((ticks[1] ?? 0) - (ticks[0] ?? 0));
  const top = Math.max(...ticks.map(Math.abs));
  if (!(step > 0) || !(top > 0)) return 4;
  return Math.min(15, Math.max(4, Math.floor(Math.log10(top)) - Math.floor(Math.log10(step)) + 1));
}

/** First and last tick: the scale's domain. */
const domain = (ticks: number[]): [number, number] => [ticks[0] ?? 0, ticks[ticks.length - 1] ?? 1];

const cls = (i: number) => `vchart-s${(i % MAX_SERIES) + 1}`;

function legend(names: Array<{ name: string; cls: string; note?: string }>): string {
  return `<div class="vchart-legend">${names.map((n) => `<span class="vchart-key"><i class="${n.cls}"></i>${esc(n.name)}${n.note ? ` <b>${esc(n.note)}</b>` : ''}</span>`).join('')}</div>`;
}

function frame(spec: ChartSpec, svg: string, keys: string): string {
  const title = spec.title ? `<figcaption class="vchart-title">${esc(spec.title)}</figcaption>` : '';
  return `<figure class="vchart" data-chart-type="${spec.type}">${title}${svg}${keys}</figure>`;
}

function cartesian(spec: ChartSpec, W: number): string {
  const scatter = spec.type === 'scatter';
  const pw = W - M.left - M.right;
  const ph = H - M.top - M.bottom;
  const stacked = spec.stacked && (spec.type === 'bar' || spec.type === 'area');
  const labels = spec.x ?? [];
  const n = scatter ? 0 : labels.length;

  // A diverging stack: a positive value stacks up from zero, a negative one down from it, and a
  // zero stays on its series' main side (the sign of its sum), so it never jumps across.
  const upSide = spec.series.map((s) => {
    const dominantUp = (s.data as Array<number | null>).reduce<number>((sum, v) => sum + (num(v) ? v : 0), 0) >= 0;
    return (v: number) => (v === 0 ? dominantUp : v > 0);
  });

  // y domain (stacked sums by category); bars and areas always start from zero.
  const ys: number[] = [];
  const xs: number[] = [];
  if (scatter) {
    for (const s of spec.series) {
      for (const [px, py] of s.data as Array<[number, number]>) {
        xs.push(px);
        ys.push(py);
      }
    }
  } else if (stacked) {
    // Mirrors the drawing below (a diverging stack): each value stacks on its own sign's side.
    for (let i = 0; i < n; i++) {
      let pos = 0;
      let neg = 0;
      spec.series.forEach((s, si) => {
        const v = (s.data as Array<number | null>)[i];
        if (!num(v)) return;
        if (upSide[si]?.(v)) pos += v;
        else neg += v;
      });
      ys.push(pos, neg);
    }
  } else {
    for (const s of spec.series) for (const v of s.data as Array<number | null>) if (num(v)) ys.push(v);
  }
  if (!ys.length) ys.push(0);
  const zeroBased = spec.type === 'bar' || spec.type === 'area';
  const ymin = zeroBased ? Math.min(0, ...ys) : Math.min(...ys);
  const ymax = zeroBased ? Math.max(0, ...ys) : Math.max(...ys);
  const yt = niceTicks(ymin, ymax);
  const [y0, y1] = domain(yt);
  const sy = (v: number) => M.top + ph - ((v - y0) / (y1 - y0 || 1)) * ph;

  let sx: (i: number) => number;
  let xAxis = '';
  if (scatter) {
    const xt = niceTicks(Math.min(...xs), Math.max(...xs));
    const [x0, x1] = domain(xt);
    sx = (v) => M.left + ((v - x0) / (x1 - x0 || 1)) * pw;
    xAxis = xt.map((t) => `<text x="${r(sx(t))}" y="${H - M.bottom + 16}" text-anchor="middle">${esc(formatValue(t))}</text>`).join('');
  } else {
    const band = pw / Math.max(n, 1);
    sx = spec.type === 'bar' ? (i) => M.left + band * i + band / 2 : (i) => (n === 1 ? M.left + pw / 2 : M.left + (pw * i) / (n - 1));
    // Thin the labels to about one per 70px, so they never overlap however narrow the column is.
    const every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(pw / 70))));
    xAxis = labels
      .map((l, i) => (i % every === 0 ? `<text x="${r(sx(i))}" y="${H - M.bottom + 16}" text-anchor="middle">${esc(l.length > 14 ? `${l.slice(0, 13)}…` : l)}</text>` : ''))
      .join('');
  }

  // Tick labels keep as many digits as the tick step needs (100.11 / 100.12 / 100.13), so two
  // distinct ticks never read the same; hover values keep six significant digits.
  const tickLabel = (t: number) => formatValue(t, spec.unit, tickDigits(yt));
  const grid = yt
    .map((t) => `<line class="vchart-grid" x1="${M.left}" x2="${W - M.right}" y1="${r(sy(t))}" y2="${r(sy(t))}"/><text x="${M.left - 6}" y="${r(sy(t) + 4)}" text-anchor="end">${esc(tickLabel(t))}</text>`)
    .join('');
  const zero = y0 < 0 && y1 > 0 ? `<line class="vchart-zero" x1="${M.left}" x2="${W - M.right}" y1="${r(sy(0))}" y2="${r(sy(0))}"/>` : '';
  const tip = (s: ChartSeries, label: string, v: number) => `<title>${esc(`${s.name} · ${label}: ${formatValue(v, spec.unit, 6)}`)}</title>`;

  let marks = '';
  if (spec.type === 'bar') {
    const band = pw / Math.max(n, 1);
    const groups = stacked ? 1 : spec.series.length;
    const inner = band * 0.72;
    const bw = inner / groups;
    for (let i = 0; i < n; i++) {
      let pos = 0;
      let neg = 0;
      spec.series.forEach((s, si) => {
        const v = (s.data as Array<number | null>)[i];
        if (!num(v)) return;
        let from: number;
        let to: number;
        if (stacked) {
          const up = upSide[si]?.(v) ?? v >= 0;
          from = up ? pos : neg;
          to = from + v;
          if (up) pos = to;
          else neg = to;
        } else {
          from = 0;
          to = v;
        }
        const x = sx(i) - inner / 2 + (stacked ? 0 : bw * si);
        const top = Math.min(sy(from), sy(to));
        const h = Math.max(Math.abs(sy(to) - sy(from)), v === 0 ? 0 : 1);
        marks += `<rect class="${cls(si)}" x="${r(x + 1)}" y="${r(top)}" width="${r(Math.max(bw - 2, 1))}" height="${r(h)}" rx="2">${tip(s, labels[i] ?? '', v)}</rect>`;
      });
    }
  } else if (spec.type === 'scatter') {
    spec.series.forEach((s, si) => {
      for (const [px, py] of s.data as Array<[number, number]>) {
        marks += `<circle class="${cls(si)}" cx="${r(sx(px))}" cy="${r(sy(py))}" r="4">${tip(s, formatValue(px), py)}</circle>`;
      }
    });
  } else {
    // line / area; stacked areas use the same diverging stack as bars. Where a stacked series
    // crosses to the other side of zero its band breaks, like a null gap, so no band is drawn
    // across the stack it is leaving (that would paint over the series below).
    const basePos = Array.from({ length: n }, () => 0);
    const baseNeg = Array.from({ length: n }, () => 0);
    spec.series.forEach((s, si) => {
      const data = s.data as Array<number | null>;
      let current: Array<[number, number, number]> = [];
      const segments = [current];
      let side: boolean | undefined;
      for (let i = 0; i < n; i++) {
        const v = data[i];
        if (!num(v)) {
          // A gap ends the run of points; the next value starts a new segment.
          if (current.length) segments.push((current = []));
          side = undefined;
          continue;
        }
        const up = upSide[si]?.(v) ?? v >= 0;
        if (stacked && side !== undefined && up !== side && current.length) segments.push((current = []));
        side = up;
        const base = up ? basePos : baseNeg;
        const lo = stacked ? (base[i] ?? 0) : 0;
        const hi = stacked ? lo + v : v;
        if (stacked) base[i] = hi;
        current.push([i, hi, lo]);
      }
      for (const seg of segments.filter((g) => g.length)) {
        const top = seg.map(([i, hi]) => `${r(sx(i))},${r(sy(hi))}`);
        if (spec.type === 'area') {
          const bottom = seg.map(([i, , lo]) => `${r(sx(i))},${r(sy(lo))}`).reverse();
          marks += `<polygon class="${cls(si)} vchart-area" points="${[...top, ...bottom].join(' ')}"/>`;
        }
        marks += `<polyline class="${cls(si)} vchart-line" points="${top.join(' ')}"/>`;
        // A dot per point carries its hover value; it sits on the series' own (stacked) top edge.
        if (n <= 60) for (const [i, hi] of seg) marks += `<circle class="${cls(si)} vchart-dot" cx="${r(sx(i))}" cy="${r(sy(hi))}" r="3">${tip(s, labels[i] ?? '', data[i] as number)}</circle>`;
      }
    });
  }

  const axisLabels =
    (spec.xLabel ? `<text class="vchart-axis-label" x="${M.left + pw / 2}" y="${H - 4}" text-anchor="middle">${esc(spec.xLabel)}</text>` : '') +
    (spec.yLabel ? `<text class="vchart-axis-label" x="12" y="${M.top + ph / 2}" text-anchor="middle" transform="rotate(-90 12 ${M.top + ph / 2})">${esc(spec.yLabel)}</text>` : '');
  const aria = esc(spec.title ?? `${spec.type} chart of ${spec.series.map((s) => s.name).join(', ')}`);
  const svg = `<svg class="vchart-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="${aria}" xmlns="http://www.w3.org/2000/svg"><g class="vchart-axis">${grid}${xAxis}${axisLabels}</g>${zero}<g class="vchart-marks">${marks}</g></svg>`;
  const keys = spec.series.length > 1 || spec.type === 'scatter' ? legend(spec.series.map((s, i) => ({ name: s.name, cls: cls(i) }))) : '';
  return frame(spec, svg, keys);
}

function pie(spec: ChartSpec): string {
  const labels = spec.x ?? [];
  const data = (spec.series[0]?.data ?? []) as Array<number | null>;
  let slices = labels.map((name, i) => ({ name, value: num(data[i]) && (data[i] as number) > 0 ? (data[i] as number) : 0 })).filter((s) => s.value > 0);
  // Six categorical slots; the rest fold into Other so no two slices share a color.
  if (slices.length > MAX_SERIES) {
    const sorted = [...slices].sort((a, b) => b.value - a.value);
    const rest = sorted.slice(MAX_SERIES - 1).reduce((sum, s) => sum + s.value, 0);
    slices = [...sorted.slice(0, MAX_SERIES - 1), { name: 'Other', value: rest }];
  }
  const total = slices.reduce((sum, s) => sum + s.value, 0);
  const cx = 150;
  const cy = 130;
  const R = 110;
  const inner = spec.type === 'donut' ? 62 : 0;
  let angle = -Math.PI / 2;
  const sliceCls = (i: number, name: string) => (name === 'Other' && i === MAX_SERIES - 1 ? 'vchart-other' : cls(i));
  const paths = slices
    .map((s, i) => {
      const sweep = (s.value / total) * Math.PI * 2;
      const a0 = angle;
      const a1 = (angle += sweep);
      const pct = `${r((s.value / total) * 100)}%`;
      const title = `<title>${esc(`${s.name}: ${formatValue(s.value, spec.unit)} (${pct})`)}</title>`;
      if (slices.length === 1) {
        return `<circle class="${sliceCls(i, s.name)}" cx="${cx}" cy="${cy}" r="${R}">${title}</circle>${inner ? `<circle class="vchart-hole" cx="${cx}" cy="${cy}" r="${inner}"/>` : ''}`;
      }
      const large = sweep > Math.PI ? 1 : 0;
      const p = (a: number, rad: number) => `${r(cx + rad * Math.cos(a))},${r(cy + rad * Math.sin(a))}`;
      const d = inner
        ? `M${p(a0, R)} A${R},${R} 0 ${large} 1 ${p(a1, R)} L${p(a1, inner)} A${inner},${inner} 0 ${large} 0 ${p(a0, inner)} Z`
        : `M${cx},${cy} L${p(a0, R)} A${R},${R} 0 ${large} 1 ${p(a1, R)} Z`;
      return `<path class="${sliceCls(i, s.name)} vchart-slice" d="${d}">${title}</path>`;
    })
    .join('');
  const centre = inner ? `<text class="vchart-total" x="${cx}" y="${cy + 6}" text-anchor="middle">${esc(formatValue(total, spec.unit))}</text>` : '';
  const aria = esc(spec.title ?? `${spec.type} chart`);
  const svg = `<svg class="vchart-svg vchart-pie" viewBox="0 0 300 260" role="img" aria-label="${aria}" xmlns="http://www.w3.org/2000/svg">${paths}${centre}</svg>`;
  const keys = legend(slices.map((s, i) => ({ name: s.name, cls: sliceCls(i, s.name), note: `${r((s.value / total) * 100)}%` })));
  return frame(spec, svg, keys);
}

/** The figure for a ```chart block's source at `width` CSS pixels, or why it cannot be drawn. */
export function renderChart(source: string, width = DEFAULT_CHART_WIDTH): ChartResult {
  const spec = parseChartSpec(source);
  if ('error' in spec) return spec;
  if ((spec.type === 'pie' || spec.type === 'donut') && !((spec.series[0]?.data ?? []) as Array<number | null>).some((v) => num(v) && v > 0)) {
    return { error: 'A pie needs at least one positive value' };
  }
  const w = Math.round(Math.min(MAX_W, Math.max(MIN_W, Number.isFinite(width) && width > 0 ? width : DEFAULT_CHART_WIDTH)));
  return { html: spec.type === 'pie' || spec.type === 'donut' ? pie(spec) : cartesian(spec, w), spec };
}
