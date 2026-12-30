import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isDocument } from '../scripts/document-only-scope.mjs';

const script = path.resolve(import.meta.dirname, '../scripts/document-only-scope.mjs');

describe('document allowlist', () => {
  it.each(['README.md', 'CHANGELOG.md', 'docs/TESTING.md', 'docs/specs/2026-11-29-vocs-playbooks.md', 'docs/wiki/concept/sessions-are-the-unit-of-work.md'])('lists %s', (file) => {
    expect(isDocument(file)).toBe(true);
  });

  it.each([
    'AGENTS.md', 'CLAUDE.md', 'docs/AGENTS.md', 'docs/nested/claude.md', '.vstack/merge.md', '.github/pull_request_template.md',
    'resources/skills/schedule/SKILL.md', 'resources/pi/agents/Plan.md', 'docs/skills/x.md', 'docs/prompts/x.md', 'docs/SKILL.md',
    'tests/fixtures/frontmatter/wiki/concept/sessions-are-the-unit-of-work.md', 'tests/support/performance-protocol.md',
    'docs/PLAYBOOK-FLOWS.md', 'docs/ENGINE.md', 'docs/playbook-flows.html', 'docs/images/readme-hero.png',
    'SECURITY.md', 'relay/README.md', 'src/docs/x.md', 'docs/.env.md', 'docs/.hidden/x.md', 'docs/node_modules/x.md',
    'docs/../src/x.md', 'docs/a.md\nsrc/b.ts', 'docs/x.md.ts', 'docs\\x.md'
  ])('leaves out %j', (file) => {
    expect(isDocument(file)).toBe(false);
  });
});

describe('document-only scope of a diff', () => {
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8' });
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), text);
  };
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'change'); };
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: repo, encoding: 'utf8' });
  const scope = (base = 'develop') => {
    const result = run(base, 'HEAD');
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };

  beforeEach(() => {
    repo = mkdtempSync(path.join(tmpdir(), 'vocs-document-scope-'));
    git('init', '-q', '-b', 'develop');
    write('docs/guide.md', '# Guide\n\nThe same text on both sides of a rename.\n');
    write('src/notes.md', '# Notes\n\nAnother text that stays the same when it moves.\n');
    write('src/a.ts', 'export {};\n');
    commit();
    git('checkout', '-qb', 'pr');
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it.each<[string, () => void, boolean]>([
    ['a document edit', () => write('docs/guide.md', '# New\n'), true],
    ['new documents', () => { write('docs/specs/new.md', '# New\n'); write('README.md', '# Hi\n'); }, true],
    ['a document deletion', () => git('rm', '-q', 'docs/guide.md'), true],
    ['a rename between documents', () => git('mv', 'docs/guide.md', 'docs/moved.md'), true],
    ['a document and code', () => { write('docs/guide.md', '# New\n'); write('src/a.ts', 'export const a = 1;\n'); }, false],
    ['a rename from code to docs', () => git('mv', 'src/notes.md', 'docs/notes.md'), false],
    ['a rename from docs to code', () => git('mv', 'docs/guide.md', 'src/guide.md'), false],
    ['a code deletion beside a document', () => { git('rm', '-q', 'src/a.ts'); write('docs/guide.md', '# New\n'); }, false],
    ['policy Markdown', () => write('AGENTS.md', 'Rules\n'), false]
  ])('%s', (_name, change, expected) => {
    change();
    commit();
    expect(scope()).toBe(`document_only=${expected}`);
  });

  it('counts only the PR side when develop has moved on', () => {
    write('docs/guide.md', '# New\n');
    commit();
    git('checkout', '-q', 'develop');
    write('src/a.ts', 'export const later = 1;\n');
    commit();
    git('checkout', '-q', 'pr');
    expect(scope()).toBe('document_only=true');
  });

  it('runs the full tier for an empty diff or one it cannot read', () => {
    expect(scope()).toBe('document_only=false');
    expect(scope('missing-ref')).toBe('document_only=false');
  });

  it('fails on missing arguments', () => {
    expect(run('develop').status).toBe(2);
  });
});
