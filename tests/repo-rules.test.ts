/**
 * Repository rules that used to be prose in AGENTS.md and docs/CONVENTIONS.md, checked here so the
 * failure message carries the instruction at the moment it applies.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { brokenLinks } from '../scripts/check-doc-links.mjs';

const root = path.resolve(__dirname, '..');
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8');
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

/**
 * Every package the shipped app loads at runtime. Adding one is the owner's decision, not a
 * side effect of a feature: ask first, and add the name here only once they have agreed.
 */
const RUNTIME_DEPENDENCIES = [
  '@agentclientprotocol/sdk', '@anthropic-ai/claude-agent-sdk', '@anthropic-ai/sdk',
  '@codemirror/commands', '@codemirror/language', '@codemirror/language-data', '@codemirror/state', '@codemirror/view',
  '@cursor/sdk', '@lezer/highlight', '@lydell/node-pty', '@modelcontextprotocol/sdk', '@openai/codex-sdk',
  '@xterm/addon-fit', '@xterm/addon-search', '@xterm/addon-serialize', '@xterm/addon-unicode11', '@xterm/addon-web-links',
  '@xterm/addon-webgl', '@xterm/headless', '@xterm/xterm',
  'diff', 'dompurify', 'electron-updater', 'marked', 'openai', 'react', 'react-dom', 'ws', 'zod', 'zustand',
];

describe('runtime dependencies', () => {
  it('adds no runtime dependency without the owner agreeing to it', () => {
    const added = Object.keys(JSON.parse(read('package.json')).dependencies ?? {}).filter((name) => !RUNTIME_DEPENDENCIES.includes(name));
    expect(added, 'A new runtime dependency needs the owner\'s approval (a UI library included; dev tooling does not). Ask, then add it to RUNTIME_DEPENDENCIES in tests/repo-rules.test.ts.').toEqual([]);
  });

  it('keeps the relay Worker free of runtime dependencies', () => {
    expect(Object.keys(JSON.parse(read('relay/package.json')).dependencies ?? {})).toEqual([]);
  });

  it('drops a removed dependency from the list too', () => {
    const present = Object.keys(JSON.parse(read('package.json')).dependencies ?? {});
    expect(RUNTIME_DEPENDENCIES.filter((name) => !present.includes(name))).toEqual([]);
  });
});

describe('tracked files', () => {
  it('never tracks build output, dependencies, test artifacts, environment files or key material', () => {
    const forbidden = /(^|\/)\.env(\..*)?$|(^|\/)\.dev\.vars$|\.(pem|key|p12|pfx)$|^(out|dist)\/|(^|\/)node_modules\/|^tests\/artifacts\//i;
    expect(tracked.filter((file) => forbidden.test(file)), 'Untrack these (git rm --cached). A deliberate non-secret fixture needs an explicit exception in this test, with the reason.').toEqual([]);
  });
});

describe('agent harness setup', () => {
  it('keeps AI attribution off commits made through Claude Code', () => {
    expect(JSON.parse(read('.claude/settings.json')).includeCoAuthoredBy).toBe(false);
  });

  it('keeps CLAUDE.md as a pure import of AGENTS.md, so every harness reads one file', () => {
    expect(read('CLAUDE.md').trim()).toBe('@AGENTS.md');
    expect(existsSync(path.join(root, 'AGENTS.md'))).toBe(true);
  });
});

describe('markdown links', () => {
  it('reports a malformed anchor and a missing doc without rejecting real links or code samples', () => {
    const fixture = mkdtempSync(path.join(tmpdir(), 'vocs-doc-links-'));
    try {
      writeFileSync(path.join(fixture, 'README.md'), [
        '[valid](topic.md#start-1)',
        '[malformed](topic.md#bad%2)',
        '[gone](missing.md)',
        '`[example](not-real.md)`',
        '```md',
        '[example](not-real.md)',
        '```',
      ].join('\n'));
      writeFileSync(path.join(fixture, 'topic.md'), '# Start\n\n# Start\n');
      expect(brokenLinks(fixture, ['README.md'])).toEqual([
        'README.md:2 -> topic.md#bad%2 (invalid URL escape)',
        'README.md:3 -> missing.md (no such file)',
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('resolve to files and headings that exist', () => {
    // Bundled resources carry their own link check (tests/v-playbooks.test.ts) and third-party text.
    const docs = tracked.filter((file) => /\.md$/i.test(file) && file !== 'CHANGELOG.md' && !file.startsWith('resources/'));
    expect(brokenLinks(root, docs), 'Fix the link or the heading it points at; a deleted doc leaves no dangling pointer behind.').toEqual([]);
  });
});
