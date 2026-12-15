/** @vitest-environment jsdom */
/// <reference types="vite/client" />
// ?raw imports, not node:fs: Node built-ins don't load under this jsdom environment.
import reportDoc from '../node_modules/vstack/skills/varchitect/REPORT.md?raw';
import skillDoc from '../node_modules/vstack/skills/varchitect/SKILL.md?raw';
import exampleData from '../node_modules/vstack/skills/varchitect/report/example-data.js?raw';
import template from '../node_modules/vstack/skills/varchitect/report/report.html?raw';
import { describe, expect, it } from 'vitest';

const DATA_TAG = '<script src="./report-data.js"></script>';

/**
 * Render the template the way a browser opens it from the temp folder: `data` runs as
 * report-data.js, then the template's own inline renderer runs against the page.
 */
function render(data: string | object): Document {
  expect(template).toContain(DATA_TAG);
  const renderers = [...template.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  expect(renderers).toHaveLength(1);
  const parsed = new DOMParser().parseFromString(template, 'text/html');
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.innerHTML = parsed.body.innerHTML; // scripts set via innerHTML don't run
  delete (window as { REPORT?: unknown }).REPORT;
  // A string runs as report-data.js; an object is assigned as-is, so JS-only shapes (array holes) survive.
  // oxlint-disable-next-line typescript/no-implied-eval -- executes local test fixture report-data.js in jsdom
  if (typeof data === 'string') new Function(data)();
  else (window as { REPORT?: unknown }).REPORT = data;
  // oxlint-disable-next-line typescript/no-implied-eval -- executes local report.html inline renderer in jsdom
  new Function(renderers[0])();
  return document;
}

function problems(doc: Document): string[] {
  const banner = doc.getElementById('problems')!;
  return banner.classList.contains('hide') ? [] : [...banner.querySelectorAll('li')].map((li) => li.textContent ?? '');
}

function exampleReport(): { candidates: Array<Record<string, unknown>>; recommendation: { id: string } } {
  const sandbox: { REPORT?: unknown } = {};
  // oxlint-disable-next-line typescript/no-implied-eval -- evaluates local example-data.js fixture in sandbox
  new Function('window', exampleData)(sandbox);
  return sandbox.REPORT as never;
}

describe('varchitect report template', () => {
  it('renders the example data with no data problems', () => {
    const doc = render(exampleData);
    expect(problems(doc)).toEqual([]);
    const rows = doc.querySelectorAll('#ledger tbody tr');
    expect(rows).toHaveLength(3);
    expect(rows[0].classList.contains('is-rec')).toBe(true);
    expect(doc.querySelector('#rec')!.textContent).toContain('Give live tool attribution one owner');
    expect(doc.querySelector('#ledger tbody tr:nth-child(2) .flag.hold')).not.toBeNull();
    // Every candidate gets a Before and an After diagram, and flow edges are drawn.
    const hosts = doc.querySelectorAll('.cand .dg-host');
    expect(hosts).toHaveLength(6);
    for (const host of hosts) expect(host.querySelector('.dg-node, .dg-mod')).not.toBeNull();
    expect(doc.querySelectorAll('#c-tool-rollup svg > path')).toHaveLength(6);
    expect(doc.querySelector('#c-first-message .callout.decision')).not.toBeNull();
  });

  it('is self-contained so it renders offline and the same way every run', () => {
    expect(template).not.toMatch(/(src|href)\s*=\s*["']?(https?:)?\/\//i);
    expect(template).not.toMatch(/@import|tailwind|mermaid/i);
  });

  it('says so when report-data.js is missing instead of rendering a blank page', () => {
    expect(problems(render(''))).toEqual(['report-data.js did not load or did not set window.REPORT.']);
  });

  it('lists data mistakes and still renders the valid candidates', () => {
    const report = exampleReport();
    const bad = report.candidates[0] as { before: { edges: Array<{ from: string; to: string }> } };
    bad.before.edges.push({ from: 'a', to: 'ghost' });
    report.candidates[1].strength = 'maybe';
    report.recommendation.id = 'nope';
    const doc = render(`window.REPORT = ${JSON.stringify(report)};`);
    expect(problems(doc)).toEqual([
      'candidates[0].before: edge a → ghost names an unknown node.',
      'candidates[1].strength must be strong, worth or speculative.',
      "recommendation.id 'nope' matches no candidate.",
    ]);
    expect(doc.querySelectorAll('#ledger tbody tr')).toHaveLength(3);
    expect(doc.querySelector('#rec')!.classList.contains('hide')).toBe(true);
  });

  it('treats every Ledger column and fact as required, so an incomplete report never passes the banner', () => {
    const report = exampleReport() as unknown as {
      candidates: Array<Record<string, unknown>>;
      recommendation: Record<string, unknown>;
    };
    delete report.candidates[0].area;
    delete report.candidates[0].files;
    delete report.candidates[0].evidence;
    delete report.recommendation.why;
    const doc = render(`window.REPORT = ${JSON.stringify(report)};`);
    expect(problems(doc)).toEqual([
      'candidates[0].area is missing.',
      'candidates[0].files must be a list of { path, range?, lines, commits }.',
      'candidates[0].evidence is missing.',
      'candidates[0].evidence.blast must be a number.',
      'candidates[0].evidence.copies must be { count, label }.',
      'candidates[0].evidence.tests must be full, partial or none.',
      'recommendation.why is missing.',
    ]);
  });

  it('reports mistyped data in the banner instead of crashing the page', () => {
    const report = exampleReport();
    report.candidates[0].files = 'src/main/analytics.ts';
    report.candidates[1].wins = 'One owner';
    (report.candidates[2] as { before: unknown }).before = { type: 'flow', rows: 'not rows' };
    const doc = render(`window.REPORT = ${JSON.stringify(report)};`);
    expect(problems(doc)).toEqual([
      'candidates[0].files must be a list of { path, range?, lines, commits }.',
      'candidates[1].wins must be a list of short phrases.',
      'candidates[2].before.rows must be a list of rows, each a list of nodes.',
    ]);
    expect(doc.querySelectorAll('#ledger tbody tr')).toHaveLength(3);
    expect(doc.querySelectorAll('#details .cand')).toHaveLength(3);
  });

  it('flags an empty report rather than rendering a blank one', () => {
    expect(problems(render('window.REPORT = {};'))).toEqual([
      'version must be 1 (got undefined).',
      'repo is missing.',
      'date is missing.',
      'commit is missing.',
      'candidates is empty.',
      'scope.text is missing.',
      'scope.method must be owner or hotspots.',
      'recommendation is missing.',
    ]);
  });

  it('never drops or misdraws data without a banner line', () => {
    const report = exampleReport() as unknown as {
      date: string;
      scope: Record<string, unknown>;
      candidates: Array<Record<string, unknown> | null>;
      recommendation: { id: string };
    };
    report.date = '29 Nov 2026';
    report.scope.method = 'vibes';
    report.scope.hotspots = [{ path: 'src/a.ts' }];
    report.candidates[0]!.hold = 'false';
    (report.candidates[0]!.after as { edges: unknown[] }).edges.push({ from: 'r', to: 'constructor' });
    (report.candidates[2]!.before as { modules: unknown[] }).modules = [null];
    report.candidates.splice(1, 0, null);
    const doc = render(`window.REPORT = ${JSON.stringify(report)};`);
    expect(problems(doc)).toEqual([
      'candidates[1] is not an object.',
      'date must be YYYY-MM-DD.',
      'candidates[0].hold must be true or false.',
      'candidates[0].after: edge r → constructor names an unknown node.',
      'candidates[3].before.modules[0] needs label, iface, impl.',
      'scope.method must be owner or hotspots.',
      'scope.hotspots must be a list of { path, lines, commits }.',
    ]);
    expect(doc.querySelector('#c-tool-rollup .flag.hold, #ledger tbody tr:first-child .flag.hold')).toBeNull();
  });

  it('does not accept built-in object names as ids or schema values', () => {
    const report = exampleReport();
    report.candidates[0].id = 'constructor';
    report.recommendation.id = 'constructor';
    report.candidates[1].strength = 'constructor';
    report.candidates[1].dependency = ['constructor'];
    (report.candidates[1].evidence as { tests: string }).tests = 'constructor';
    const list = problems(render(`window.REPORT = ${JSON.stringify(report)};`));
    expect(list).toEqual([
      'candidates[1].strength must be strong, worth or speculative.',
      'candidates[1].dependency must be a list of: in-process, local-substitutable, ports-and-adapters, mock.',
      'candidates[1].evidence.tests must be full, partial or none.',
    ]);
  });

  it('checks cross-references and list holes strictly, so nothing vanishes without a banner line', () => {
    const report = exampleReport() as unknown as {
      candidates: Array<Record<string, unknown>>;
      recommendation: { id: unknown };
    };
    report.recommendation.id = ['tool-rollup'];
    const edges = (report.candidates[0].before as { edges: Array<Record<string, unknown>> }).edges;
    edges[0].from = ['a'];
    const files = report.candidates[1].files as unknown[];
    // oxlint-disable-next-line typescript/no-array-delete -- deliberately creates a sparse array hole to test rejection
    delete files[1]; // a hole, as in a JS literal [a, , b]
    (report.candidates[2].evidence as Record<string, unknown>).lines = 1;
    const doc = render(report);
    expect(problems(doc)).toEqual([
      'candidates[0].before: edge endpoints must be node ids (got a → c).',
      'candidates[1].files must be a list of { path, range?, lines, commits }.',
      'candidates[2].evidence.lines is computed from files[]; remove it.',
      'recommendation.id must be a candidate id string.',
    ]);
  });

  it('totals lines and commits from the file list', () => {
    const doc = render(exampleData);
    const first = doc.querySelectorAll('#ledger tbody tr:first-child td.num');
    // 749 + 437 + 372 lines and 29 + 15 + 11 commits across tool-rollup's three files.
    expect([...first].map((td) => td.textContent)).toEqual(['01', '1,558', '55', '1']);
  });

  it('is what the skill tells the agent to copy', () => {
    expect(skillDoc).toContain('report/report.html');
    expect(reportDoc).toContain('report/report.html');
    expect(reportDoc).toContain('report-data.js');
  });
});
