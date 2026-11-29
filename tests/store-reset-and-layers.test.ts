/**
 * Regression guards for Wave 2 renderer architecture:
 * - Store `reset()` clears all per-host state and queued streaming deltas atomically.
 * - Every stylesheet a renderer module imports declares the canonical `@layer` order up front
 *   (so Rollup chunk ordering can never invert cascade precedence) and keeps every rule inside a
 *   layer; `main.tsx` imports `styles.css` before `App`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useStore } from '../src/renderer/src/store';

const CANONICAL_LAYERS = '@layer tokens, reset, base, components, features, themes, modes;';

describe('store reset isolation', () => {
  it('clears per-host overlay state and drops queued streaming deltas on reset', () => {
    const rafQueue: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    try {
      useStore.setState({
        sessions: [],
        transcripts: { s1: [{ id: 'a1', kind: 'assistant', ts: 1, text: 'hi' }] },
        archiving: { s1: true },
        fileReveal: { sessionId: 's1', path: 'src' },
        subagentReveal: { sessionId: 's1', runId: 'r1' },
        searchJump: { sessionId: 's1', itemId: 'a1', n: 1 },
        processSummary: { total: 1, running: 1 } as never
      });

      // Queue a streaming delta before reset.
      useStore.getState().applyEvent({
        sessionId: 's1',
        ts: 2,
        event: { type: 'item.delta', id: 'a1', textDelta: ' stale-from-previous-host' }
      });
      expect(rafQueue).toHaveLength(1);

      // Reset for a host switch, then install a fresh session sharing id `s1`.
      useStore.getState().reset();
      const afterReset = useStore.getState();
      expect(afterReset.archiving).toEqual({});
      expect(afterReset.fileReveal).toBeNull();
      expect(afterReset.subagentReveal).toBeNull();
      expect(afterReset.searchJump).toBeNull();
      expect(afterReset.processSummary).toBeNull();

      useStore.setState({ transcripts: { s1: [{ id: 'a1', kind: 'assistant', ts: 10, text: 'fresh' }] } });
      // Flush the pre-reset RAF callback: it must not mutate the new host's transcript.
      rafQueue.forEach((cb) => cb(16));
      expect(useStore.getState().transcripts.s1).toEqual([{ id: 'a1', kind: 'assistant', ts: 10, text: 'fresh' }]);
    } finally {
      if (origRaf) vi.stubGlobal('requestAnimationFrame', origRaf);
      else vi.unstubAllGlobals();
      useStore.getState().reset();
    }
  });
});

describe('renderer CSS cascade layers', () => {
  const root = process.cwd();
  const rendererDir = path.join(root, 'src', 'renderer', 'src');
  const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');
  const rel = (abs: string): string => path.relative(root, abs).split(path.sep).join('/');
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
  const files = walk(rendererDir);
  const sheets = files.filter((file) => file.endsWith('.css'));

  /** Stylesheets a renderer module imports directly; each one is its own chunk in the bundle. */
  const moduleSheets = [...new Set(files.filter((file) => /\.tsx?$/.test(file)).flatMap((file) =>
    [...fs.readFileSync(file, 'utf8').matchAll(/^import\s+['"](\.{1,2}\/[^'"]+\.css)['"];?/gm)].map((m) => path.resolve(path.dirname(file), m[1]))))].sort();

  /** Top-level statements after comments are stripped: an at-rule prelude ending in `;`, or a prelude and its block. */
  const topLevel = (css: string): { prelude: string; block: boolean }[] => {
    const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const out: { prelude: string; block: boolean }[] = [];
    let start = 0;
    let depth = 0;
    let prelude = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '{') {
        if (depth === 0) prelude = text.slice(start, i).trim();
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          out.push({ prelude, block: true });
          start = i + 1;
        }
      } else if (ch === ';' && depth === 0) {
        out.push({ prelude: text.slice(start, i).trim(), block: false });
        start = i + 1;
      }
    }
    if (text.slice(start).trim()) out.push({ prelude: text.slice(start).trim(), block: false });
    return out;
  };

  it('imports styles.css before App in main.tsx', () => {
    const main = read('src/renderer/src/main.tsx');
    expect(main.indexOf("import './styles.css'")).toBeGreaterThan(-1);
    expect(main.indexOf("import './styles.css'")).toBeLessThan(main.indexOf("import { App } from './App'"));
  });

  it('finds the module stylesheets it guards', () => {
    // Guard against the glob silently matching nothing (a moved folder, a changed import style).
    expect(moduleSheets.map(rel)).toEqual(expect.arrayContaining([
      'src/renderer/src/styles.css',
      'src/renderer/src/ui-zen.css',
      'src/renderer/src/components/settings.css',
      'src/renderer/src/components/mission-control.css',
      'src/renderer/src/components/shared-skills.css'
    ]));
  });

  it('declares the canonical layer order in every stylesheet a module imports', () => {
    for (const file of moduleSheets) {
      const content = fs.readFileSync(file, 'utf8');
      const declPos = content.indexOf(CANONICAL_LAYERS);
      const blockPos = content.search(/@layer\s+[a-z]+\s*\{/);
      expect(declPos, `${rel(file)} missing canonical @layer order`).toBeGreaterThan(-1);
      if (blockPos !== -1) expect(declPos, `${rel(file)} must declare layer order before any @layer block`).toBeLessThan(blockPos);
    }
  });

  /** Deliberately unlayered rules, by file: selectors that must compete with unlayered styles a library injects at runtime. */
  const UNLAYERED_ON_PURPOSE: Record<string, RegExp> = {
    // CodeMirror injects unlayered defaults; its scoped overrides must be unlayered to win.
    'src/renderer/src/components/file-editor.css': /^\.file-source-editor \.cm-editor\b/
  };

  it('keeps every rule of a module stylesheet inside a cascade layer', () => {
    // An unlayered rule outranks every layer, so it would beat the themes and Zen restyles.
    for (const file of moduleSheets) {
      const exempt = UNLAYERED_ON_PURPOSE[rel(file)];
      for (const statement of topLevel(fs.readFileSync(file, 'utf8'))) {
        const layered = statement.block
          ? /^@layer\s+[a-z]+$/.test(statement.prelude)
          : /^@layer\s+[a-z, ]+$/.test(statement.prelude) || /^@import\s+\S+\s+layer\([a-z]+\)$/.test(statement.prelude);
        const allowed = layered || (statement.block && !!exempt && statement.prelude.split(',').every((s) => exempt.test(s.trim())));
        expect(allowed, `${rel(file)}: \`${statement.prelude.slice(0, 80)}\` is outside a cascade layer`).toBe(true);
      }
    }
  });

  it('reaches every renderer stylesheet through a module import or a layered @import', () => {
    const imported = new Set(moduleSheets);
    for (const file of sheets) {
      for (const m of fs.readFileSync(file, 'utf8').matchAll(/@import\s+['"](\.{1,2}\/[^'"]+\.css)['"]\s+layer\([a-z]+\)/g)) imported.add(path.resolve(path.dirname(file), m[1]));
    }
    expect(sheets.filter((file) => !imported.has(file)).map(rel)).toEqual([]);
  });
});
