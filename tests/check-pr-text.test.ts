import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkBody, checkCommitMessage, checkTitle } from '../scripts/check-pr-text.mjs';

const report = [
  '- **Task** — Fix the stuck status.',
  '- **Done** — Status clears when approvals are cancelled.',
  '- **Files** — `src/main/session-manager.ts`',
  '- **Verification** — `npx vitest run tests/x.test.ts`: 3 passed.',
  '- **PR** — Open.',
].join('\n');

describe('pull request title', () => {
  it.each([
    'fix(sessions): clear the awaiting status when approvals are cancelled',
    'feat: copy assistant responses from the transcript',
    'feat(api)!: drop the legacy route',
    'docs: fix stale paths, names and the PR title example',
    'fix(pi): deliver desktop subagent Stop and Steer to the child',
    'feat: PR analytics tab',
    'fix: keep approvals in step (#42)',
    'docs: review #42 before upgrading',
  ])('accepts %s', (title) => {
    expect(checkTitle(title)).toEqual([]);
  });

  it.each([
    ['feat: Copy assistant responses from the transcript', 'capital'],
    ['Copy assistant responses', 'not "<type>'],
    ['feature: add a thing', 'not "<type>'],
    ['fix(Sessions): clear it', 'not "<type>'],
    ['feat: Éviter le blocage', 'capital'],
    ['fix: A blocked status clears', 'capital'],
    ['fix:  ', 'not "<type>'],
    ['fix: address review item #3', 'list ordinal'],
  ])('rejects %s', (title, reason) => {
    expect(checkTitle(title).join('\n')).toContain(reason);
  });
});

describe('pull request description', () => {
  it('accepts the fixed report fields in order, with or without Notes', () => {
    expect(checkBody(report)).toEqual([]);
    expect(checkBody(`${report}\n- **Notes** — Follow-up to #392.`)).toEqual([]);
  });

  it('names the missing fields', () => {
    expect(checkBody('Fixes the stuck status.\n\n- **Verification** — ran it.')).toEqual([
      expect.stringContaining('missing report field(s): Task, Done, Files, PR'),
    ]);
  });

  it('rejects fields out of order', () => {
    const swapped = report.split('\n');
    [swapped[1], swapped[3]] = [swapped[3]!, swapped[1]!];
    expect(checkBody(swapped.join('\n')).join('\n')).toContain('out of order');
  });

  it('requires optional Notes last and every report field at most once', () => {
    expect(checkBody(`- **Notes** — Before the report.\n${report}`).join('\n')).toContain('out of order');
    expect(checkBody(`${report}\n- **Done** — Twice.`).join('\n')).toContain('repeats report field(s): Done');
  });

  it.each([
    (text: string) => `~~~markdown\n${text}\n~~~`,
    (text: string) => `\`\`\`\`markdown\n\`\`\`\n${text}\n\`\`\`\``,
    (text: string) => `<!--\n${text}\n-->`,
    (text: string) => text.replace(/^/gm, '    '),
  ])('does not count hidden report examples', (hide) => {
    expect(checkBody(hide(report)).join('\n')).toContain('missing report field(s): Task, Done, Files, Verification, PR');
  });

  it('does not hide later fields when a code span contains a literal comment opener', () => {
    expect(checkBody(report.replace('Status clears when approvals are cancelled.', 'Document the literal `<!--`.'))).toEqual([]);
  });

  it('rejects a hash-number used as a list ordinal but not a real reference or a code span', () => {
    expect(checkBody(`${report}\n- **Notes** — Addressed review item #3.`).join('\n')).toContain('list ordinal');
    expect(checkBody(`${report}\n\n#2: renamed the helper`).join('\n')).toContain('list ordinal');
    expect(checkBody(`${report}\n- **Notes** — Review #392; closes example/repo#17.`)).toEqual([]);
    expect(checkBody(`${report}\n\n- #42.`)).toEqual([]);
    expect(checkBody(`${report}\n- **Notes** — The literal \`\`format \`x\` as item #3\`\` stays unlinked.`)).toEqual([]);
    expect(checkBody(`${report}\n- **Notes** — [Review item #3](https://github.com/example/repo/issues/3).`)).toEqual([]);
  });

  it('exempts bot descriptions from the report fields, not ordinal misuse', () => {
    expect(checkBody('Bumps zod from 4.6.7 to 4.6.8.', 'dependabot[bot]')).toEqual([]);
    expect(checkBody('Address review item #3.', 'dependabot[bot]').join('\n')).toContain('list ordinal');
  });
});

describe('commit messages', () => {
  it('accepts a plain message and a deliberate reference', () => {
    expect(checkCommitMessage('Show the shell\'s directory in the terminal strip\n\nFollow-up to #392.')).toEqual([]);
  });

  it('rejects co-author trailers, generated-with lines and ordinal hash-numbers', () => {
    expect(checkCommitMessage('Fix it\n\nCo-Authored-By: Someone <s@example.invalid>').join('\n')).toContain('Co-Authored-By');
    expect(checkCommitMessage('Fix it\r\n\r\n🤖 Generated with a coding agent').join('\n')).toContain('Generated with');
    expect(checkCommitMessage('Address review point #2').join('\n')).toContain('list ordinal');
  });

  it('does not mistake ordinary prose or a quoted key for a trailer', () => {
    expect(checkCommitMessage('Describe attribution\n\nCo-Authored-By: is a documented key.\n\nThe examples were generated with a fixture script.')).toEqual([]);
  });
});

const script = path.resolve(import.meta.dirname, '../scripts/check-pr-text.mjs');
const title = 'fix: clear stuck status';

function cli(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd, encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, GITHUB_EVENT_PATH: undefined, PR_TITLE: undefined, PR_BODY: undefined, PR_AUTHOR: undefined, ...env },
  });
}

function withRepo(test: (cwd: string, commit: (message: string) => string) => void) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vocs pr text-'));
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=.git/no-hooks', ...args,
  ], { cwd, encoding: 'utf8' }).trim();
  try {
    git('init', '-q', '--object-format=sha1');
    test(cwd, (message) => {
      git('commit', '-q', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD');
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const githubEvent = (base: string, head: string, text: { title: string; body: string | null }, branch = 'develop') =>
  JSON.stringify({ pull_request: { ...text, user: { login: 'test' }, base: { sha: base, ref: branch }, head: { sha: head } } });

describe('PR text CLI', () => {
  it('reads the current event file after a title/body edit without a new head or echoing the metadata', () => withRepo((cwd, commit) => {
    const base = commit('Already on base\n\nCo-Authored-By: Base <base@example.invalid>');
    const head = commit(title);
    const event = path.join(cwd, 'event.json');
    const run = () => cli(cwd, ['--github-event'], { GITHUB_EVENT_PATH: event, PR_TITLE: title, PR_BODY: report });
    writeFileSync(event, githubEvent(base, head, { title, body: report }));
    const valid = run();
    expect(valid.status, valid.stderr).toBe(0);

    const privateTitle = 'invalid metadata with "quotes"';
    writeFileSync(event, githubEvent(base, head, { title: privateTitle, body: null }));
    const edited = run();
    expect(edited.status, edited.stderr).toBe(1);
    expect(edited.stderr).toContain('PR title is not');
    expect(edited.stderr).toContain('missing report field(s): Task, Done, Files, Verification, PR');
    expect(edited.stdout + edited.stderr).not.toContain(privateTitle);
  }));

  it('checks the sole commit subject when it supplies the default squash title, and trailers throughout the PR range', () => withRepo((cwd, commit) => {
    const base = commit('Already on base\n\nGenerated with a base tool');
    const sole = commit('Clear stuck status');
    const local = (head: string) => cli(cwd, ['--base', base, '--head', head], { PR_TITLE: title, PR_BODY: report });
    const badSubject = local(sole);
    expect(badSubject.status, badSubject.stderr).toBe(1);
    expect(badSubject.stderr).toMatch(/sole commit .*default squash title/);

    const event = path.join(cwd, 'event.json');
    const fromEvent = (head: string, branch = 'develop') => {
      writeFileSync(event, githubEvent(base, head, { title, body: report }, branch));
      return cli(cwd, ['--github-event'], { GITHUB_EVENT_PATH: event });
    };
    const squash = fromEvent(sole);
    expect(squash.status, squash.stderr).toBe(1);
    expect(squash.stderr).toMatch(/sole commit .*default squash title/);
    const rebase = fromEvent(sole, 'master');
    expect(rebase.status, rebase.stderr).toBe(0);

    const beforeTrailer = commit('Cover cleared status');
    const bad = commit('Unlogged fixture subject\n\nCo-Authored-By: Someone <unlogged@example.invalid>\nGenerated with a coding agent');
    const head = commit('Document cleared status');
    const pinned = fromEvent(beforeTrailer);
    expect(pinned.status, pinned.stderr).toBe(0);
    const trailers = fromEvent(head);
    expect(trailers.status, trailers.stderr).toBe(1);
    expect(trailers.stderr).toContain(`commit ${bad.slice(0, 7)}`);
    expect(trailers.stderr).toContain('Co-Authored-By');
    expect(trailers.stderr).toContain('Generated with');
    expect(trailers.stdout + trailers.stderr).not.toMatch(/Unlogged fixture subject|unlogged@example\.invalid/);

    // The ship PR rebases commits already integrated on develop. Do not make the new
    // rule retroactive and require rewriting that shipped history.
    const ship = fromEvent(head, 'master');
    expect(ship.status, ship.stderr).toBe(0);
    expect(ship.stdout).toContain('develop PRs');
  }));

  it('does not pass on partial ranges or missing workflow metadata', () => {
    const cwd = path.dirname(script);
    const missing = cli(cwd, ['--github-event'], { PR_TITLE: title, PR_BODY: report });
    expect(missing.status, missing.stderr).toBe(2);
    expect(missing.stderr).toContain('GITHUB_EVENT_PATH');
    const partial = cli(cwd, ['--title', title, '--base', 'HEAD']);
    expect(partial.status, partial.stderr).toBe(2);
    expect(partial.stderr).toContain('--base and --head');
  });
});
