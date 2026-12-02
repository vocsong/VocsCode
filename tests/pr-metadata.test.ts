/** The PR metadata check enforces the repo's written GitHub text rules (scripts/pr-metadata.mjs). */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkPrMetadata } from '../scripts/pr-metadata.mjs';

const body = [
  '- **Task** — Fix the thing.',
  '- **Done** — Fixed it.',
  '- **Files** — `src/a.ts`',
  '- **Verification** — `npm run lint` passes.',
  '- **PR** — This PR.',
  '- **Notes** — None.',
  '',
  'Closes #12',
].join('\n');
const ok = { title: 'fix(git): keep the thing working', body, commits: ['fix(git): keep the thing working'] };

describe('PR title', () => {
  it.each(['feat: add a setting', 'fix(ipc): keep checks in step', 'feat!: drop the old format', 'chore(release): v1.2.3', 'docs: `npm run lint` covers it', 'test: 2 more cases'])('accepts %s', (title) => {
    expect(checkPrMetadata({ ...ok, title }).errors).toEqual([]);
  });

  it.each([
    ['Fix the thing', /not a Conventional Commits subject/],
    ['feature: add a setting', /not a Conventional Commits subject/],
    ['fix:missing space', /not a Conventional Commits subject/],
    ['feat: Add a setting', /starts with a capital/],
    ['fix(git): Keep it', /starts with a capital/],
  ])('refuses %s', (title, message) => {
    expect(checkPrMetadata({ ...ok, title }).errors).toEqual([expect.stringMatching(message)]);
  });
});

describe('commit trailers', () => {
  it.each([
    'fix: a\n\nCo-Authored-By: Someone <x@example.invalid>',
    'fix: a\n\nco-authored-by: Someone <x@example.invalid>',
    'fix: a\n\n🤖 Generated with Claude Code',
    'fix: a\n\nGenerated with Codex',
  ])('refuses an attribution trailer', (message) => {
    expect(checkPrMetadata({ ...ok, commits: [message] }).errors).toEqual([expect.stringMatching(/attribution trailer/)]);
  });

  it('allows commits that only mention a tool in prose', () => {
    expect(checkPrMetadata({ ...ok, commits: ['fix: pass Claude reviewers an MCP config file\n\nThe Claude CLI generated with an empty config fails.'] }).errors).toEqual([]);
  });
});

describe('Report tight description', () => {
  it('accepts the fields in order, with or without Notes', () => {
    expect(checkPrMetadata(ok).errors).toEqual([]);
    expect(checkPrMetadata({ ...ok, body: body.replace('- **Notes** — None.\n', '') }).errors).toEqual([]);
  });

  it('accepts the fields as headings', () => {
    expect(checkPrMetadata({ ...ok, body: '## Task\n\nx\n\n## Done\n\nx\n\n## Files\n\nx\n\n## Verification\n\nx\n\n## PR\n\nx' }).errors).toEqual([]);
    expect(checkPrMetadata({ ...ok, body: '## Task force\n\n## Done\n\n## Files\n\n## Verification\n\n## PR' }).errors).toEqual([expect.stringMatching(/missing the \*\*Task\*\* field/)]);
  });

  it('names a missing field', () => {
    expect(checkPrMetadata({ ...ok, body: body.replace('- **Files** — `src/a.ts`\n', '') }).errors).toEqual([expect.stringMatching(/missing the \*\*Files\*\* field/)]);
    expect(checkPrMetadata({ ...ok, body: null }).errors).toHaveLength(5);
  });

  it.each(['```', '~~~'])('does not count report fields inside %s fences', (fence) => {
    const example = ['## Task', '## Done', '## Files', '## Verification', '## PR'].join('\n');
    const fenced = `${fence}markdown\n${example}\n${fence}`;
    expect(checkPrMetadata({ ...ok, body: fenced }).errors).toHaveLength(5);
    expect(checkPrMetadata({ ...ok, body: `${fenced}\n\n${body}` }).errors).toEqual([]);
  });

  it('names a field out of order', () => {
    const swapped = body.replace('- **Done** — Fixed it.\n- **Files** — `src/a.ts`', '- **Files** — `src/a.ts`\n- **Done** — Fixed it.');
    expect(checkPrMetadata({ ...ok, body: swapped }).errors).toEqual([expect.stringMatching(/\*\*Files\*\* out of order/)]);
  });
});

describe('issue references', () => {
  it('warns about every # + digits outside code, without failing', () => {
    const result = checkPrMetadata({ ...ok, body: `${body}\nSee review item 3, \`#99\` and \n\`\`\`\n#77\n\`\`\`\nand #12 again, and a.b/#5 and &#39;` });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual(['description links #12; confirm each is an intended issue or PR reference']);
  });

  it('treats commit messages as plain text, even inside backticks', () => {
    const result = checkPrMetadata({ ...ok, commits: ['chore: document `#99`'] });
    expect(result.warnings).toContain('commit 1 links #99; confirm each is an intended issue or PR reference');
  });
});

describe('CLI', () => {
  it('reads the event file and commit range, and exits 1 on errors', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vocs-pr-metadata-'));
    try {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
      git('init', '-q', '-b', 'develop');
      git('config', 'user.email', 'test@example.invalid');
      git('config', 'user.name', 'Test');
      git('commit', '-q', '--allow-empty', '-m', 'Base');
      const base = git('rev-parse', 'HEAD');
      git('commit', '-q', '--allow-empty', '-m', 'fix: a change\n\nCo-Authored-By: Bot <bot@example.invalid>');
      const head = git('rev-parse', 'HEAD');
      const event = path.join(dir, 'event.json');
      const script = path.join(process.cwd(), 'scripts/pr-metadata.mjs');
      writeFileSync(event, JSON.stringify({ pull_request: { title: 'Fix a change', body } }));
      const bad = spawnSync(process.execPath, [script, '--event', event, '--range', `${base}..${head}`], { cwd: dir, encoding: 'utf8' });
      expect(bad.status).toBe(1);
      expect(bad.stdout).toContain('::error::Title is not a Conventional Commits subject');
      expect(bad.stdout).toContain('::error::Commit 1 has an attribution trailer');
      expect(bad.stdout).toContain('::warning::description links #12');
      git('commit', '-q', '--amend', '--allow-empty', '-m', 'fix: a change');
      writeFileSync(event, JSON.stringify({ pull_request: { title: 'fix: a change', body } }));
      const good = spawnSync(process.execPath, [script, '--event', event, '--range', `${base}..${git('rev-parse', 'HEAD')}`], { cwd: dir, encoding: 'utf8' });
      expect(good.status, good.stdout).toBe(0);
      expect(good.stdout).toContain('PR metadata follows the repo rules.');

      git('switch', '-q', '-c', 'topic');
      git('commit', '-q', '--allow-empty', '-m', 'fix: topic change');
      git('switch', '-q', 'develop');
      git('merge', '-q', '--no-ff', '-m', 'Merge topic\n\nCo-Authored-By: Bot <bot@example.invalid>', 'topic');
      const merge = spawnSync(process.execPath, [script, '--event', event, '--range', `${base}..${git('rev-parse', 'HEAD')}`], { cwd: dir, encoding: 'utf8' });
      expect(merge.status, merge.stdout).toBe(1);
      expect(merge.stdout).toContain('::error::Commit 1 has an attribution trailer');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs from the workflow with the event file and the PR commit range', () => {
    const workflow = readFileSync(path.join(process.cwd(), '.github/workflows/pr-metadata.yml'), 'utf8');
    expect(workflow).toContain('node scripts/pr-metadata.mjs --event "$GITHUB_EVENT_PATH" --range "$BASE_SHA..$HEAD_SHA"');
    expect(workflow).toContain('fetch-depth: 0');
    expect(workflow).not.toMatch(/\$\{\{\s*github\.event\.pull_request\.(?:title|body)/);
  });
});
