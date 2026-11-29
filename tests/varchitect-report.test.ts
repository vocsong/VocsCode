/** @vitest-environment jsdom */
/// <reference types="vite/client" />
// ?raw imports, not node:fs: Node built-ins don't load under this jsdom environment.
import reportDoc from '../resources/skills/varchitect/REPORT.md?raw';
import skillDoc from '../resources/skills/varchitect/SKILL.md?raw';
import exampleData from '../resources/skills/varchitect/report/example-data.js?raw';
import template from '../resources/skills/varchitect/report/report.html?raw';
import { describe, expect, it } from 'vitest';

const DATA_TAG = '<script src="./report-data.js"></script>';

/**
 * Render the template the way a browser opens it from the temp folder: `data` runs as
 * report-data.js, then the template's own inline renderer runs against the page.
 */
function render(data: string): Document {
  expect(template).toContain(DATA_TAG);
  const renderers = [...template.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
  expect(renderers).toHaveLength(1);
  const parsed = new DOMParser().parseFromString(template, 'text/html');
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.innerHTML = parsed.body.innerHTML; // scripts set via innerHTML don't run
  delete (window as { REPORT?: unknown }).REPORT;
  new Function(data)();
  new Function(renderers[0])();
  return document;
}

function problems(doc: Document): string[] {
  const banner = doc.getElementById('problems')!;
  return banner.classList.contains('hide') ? [] : [...banner.querySelectorAll('li')].map((li) => li.textContent ?? '');
}

function exampleReport(): { candidates: Array<Record<string, unknown>>; recommendation: { id: string } } {
  const sandbox: { REPORT?: unknown } = {};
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

  it('is what the skill tells the agent to copy', () => {
    expect(skillDoc).toContain('report/report.html');
    expect(reportDoc).toContain('report/report.html');
    expect(reportDoc).toContain('report-data.js');
  });
});
