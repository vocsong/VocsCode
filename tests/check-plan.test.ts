import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createCheckPlan, type CheckPlan } from '../scripts/check-plan.mjs';

const root = path.resolve(import.meta.dirname, '..');
const policyPath = 'scripts/check-policy.json';
const readPolicy = () => readFileSync(path.join(root, policyPath), 'utf8');

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', [
    '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=.git/no-hooks', ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function invoke(cwd: string, args = ['--base', 'develop', '--candidate', 'HEAD']) {
  return spawnSync(process.execPath, [path.join(root, 'scripts/check-plan.mjs'), ...args], {
    cwd, encoding: 'utf8', timeout: 15_000,
  });
}

function plan(result: ReturnType<typeof invoke>): CheckPlan {
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

function withRepo(check: (repo: {
  cwd: string;
  write: (file: string, content: string) => void;
  commit: () => string;
  run: (args?: string[]) => ReturnType<typeof invoke>;
}) => void, bootstrap = false) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'vocs check plan-'));
  const write = (file: string, content: string) => {
    const dest = path.join(cwd, file);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  };
  const commit = () => {
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-m', 'Check plan fixture');
    return git(cwd, 'rev-parse', 'HEAD');
  };
  try {
    git(cwd, 'init', '-b', 'develop');
    write('.gitignore', 'node_modules/\n');
    if (!bootstrap) write(policyPath, readPolicy());
    mkdirSync(path.join(cwd, 'scripts'), { recursive: true });
    for (const script of ['test-changed.mjs', 'test-changed-scope.mjs', 'vitest-bin.mjs']) {
      copyFileSync(path.join(root, 'scripts', script), path.join(cwd, 'scripts', script));
    }
    // Use PR 776's real CLI but control listing at the Vitest process boundary.
    write('node_modules/vitest/package.json', '{"bin":{"vitest":"vitest.mjs"},"version":"0.0.0"}');
    write('node_modules/vitest/vitest.mjs', `
      import { writeFileSync } from 'node:fs';
      const list = process.argv.find((arg) => arg.startsWith('--json='));
      writeFileSync(list.slice(7), '[]');
    `);
    commit();
    git(cwd, 'switch', '-c', 'feature');
    check({ cwd, write, commit, run: (args) => invoke(cwd, args) });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

it.each([
  ['docs/EXAMPLE.md', ['review.prose']],
  ['.vocs/playbooks/feature-map.md', ['offline.playbook-skills']],
  ['resources/skills/vverify/SKILL.md', ['offline.playbook-skills']],
  ['tests/fixtures/example.md', ['offline.changed-tests']],
  ['package.json', ['offline.full']],
  ['package-lock.json', ['offline.full']],
  ['vitest.config.ts', ['offline.full']],
  ['tsconfig.test.json', ['offline.full']],
  ['scripts/test-pr.mjs', ['offline.full']],
  ['resources/skills/vcore/scripts/builders.mjs', ['offline.playbook-skills', 'windows.builder']],
  ['resources/skills/vfeature/pi/builder-wake.ts', ['windows.builder']],
  ['tests/playbook-builders-cleanup.test.ts', ['windows.builder']],
  ['src/main/process-tracker.ts', ['windows.offline', 'e2e.processes']],
  ['src/main/store.ts', ['formal.session-completion-ownership']],
  ['src/renderer/src/styles.css', ['e2e.themes', 'e2e.ui-modes']],
  ['src/main/harness/pi.ts', ['live.harness', 'live.pi-integration', 'formal.session-completion-ownership']],
] as const)('routes %s according to the coverage map', (file, ids) => {
  withRepo(({ write, commit, run }) => {
    write(file, 'changed\n');
    const candidate = commit();
    const result = plan(run());
    expect(result).toMatchObject({ version: 1, candidate, policySource: 'base', policyChanged: false, changed: [file], uncovered: [] });
    const selected = result.checks.map(({ id }) => id);
    expect(selected).toEqual(expect.arrayContaining([...ids]));
    if (file.startsWith('docs/')) expect(selected).toEqual(['review.prose']);
    if (file.startsWith('.vocs/')) expect(selected).not.toContain('skill-pack.version');
    if (file.startsWith('resources/skills/')) expect(selected).not.toContain('skill-pack.version');
  });
});

it('selects the pack version command only when present at a pinned commit', () => {
  withRepo(({ cwd, write, commit, run }) => {
    write('scripts/skill-pack-version.mjs', '');
    write('resources/skills/vverify/SKILL.md', 'changed');
    commit();
    expect(plan(run()).checks).toContainEqual(expect.objectContaining({ id: 'skill-pack.version', required: true }));
    // The installed base requirement cannot be waived by deleting its runner.
    rmSync(path.join(cwd, 'scripts/skill-pack-version.mjs'));
    write('resources/skills/vverify/SKILL.md', 'changed again');
    commit();
    expect(plan(run(['--base', 'HEAD~1', '--candidate', 'HEAD'])).checks).toContainEqual(expect.objectContaining({ id: 'skill-pack.version', required: true }));
  });
});

it('merges overlapping requirements and is stable across runs, argument and input orders', () => {
  withRepo(({ write, commit, run }) => {
    const verify = { id: 'verify', kind: 'command', required: false, command: 'npm run lint', needs: ['y'] };
    const weak = { id: 'z', paths: ['demo/**'], checks: [verify, { ...verify, id: 'optional' }] };
    const strong = { id: 'a', paths: ['demo/*.txt', 'demo/a.*'], checks: [{ ...verify, required: true, needs: ['y', 'x'] }] };
    const { fallback } = JSON.parse(readPolicy());
    write(policyPath, JSON.stringify({ rules: [weak, strong], fallback }));
    const base = commit();
    write('demo/z.txt', 'Z');
    write('demo/a.txt', 'A');
    const candidate = commit();
    const first = run(['--base', base, '--candidate', candidate, '--available', 'q,p']);
    expect(plan(first)).toMatchObject({
      changed: ['demo/a.txt', 'demo/z.txt'],
      checks: [{ id: 'optional', required: false, status: 'blocked', blockedBy: ['y'] }, {
        id: 'verify', required: true, status: 'blocked', blockedBy: ['x', 'y'],
        reasons: [{ rule: 'a', paths: ['demo/a.txt', 'demo/z.txt'] }, { rule: 'z', paths: ['demo/a.txt', 'demo/z.txt'] }],
      }],
      missingPrerequisites: [{ id: 'verify', blockedBy: ['x', 'y'] }],
    });
    expect(run(['--available', 'p,q', '--candidate', candidate, '--base', base]).stdout).toBe(first.stdout);
    expect(run(['--base', base, '--candidate', candidate, '--available', 'q,p']).stdout).toBe(first.stdout);
  });
});

it('falls back to full offline for uncovered paths, including the old name of a rename', () => {
  withRepo(({ cwd, write, commit, run }) => {
    write('unexpected area.txt', 'same file');
    const base = commit();
    git(cwd, 'mv', 'unexpected area.txt', 'README.md');
    commit();
    const result = plan(run(['--base', base, '--candidate', 'HEAD']));
    expect(result.changed).toEqual(['README.md', 'unexpected area.txt']);
    expect(result.uncovered).toEqual(['unexpected area.txt']);
    expect(result.checks).toContainEqual(expect.objectContaining({
      id: 'offline.full', required: true, reasons: [{ rule: 'fallback', paths: ['unexpected area.txt'] }],
    }));
  });
});

it('never lets the candidate or the working tree remove a trusted requirement', () => {
  withRepo(({ write, commit, run }) => {
    const { rules, fallback } = JSON.parse(readPolicy());
    write(policyPath, JSON.stringify({ rules: rules.filter(({ id }: { id: string }) => id !== 'session-completion-ownership'), fallback }));
    write('src/main/store.ts', 'changed');
    commit();
    write(policyPath, 'not even JSON');
    const result = plan(run());
    expect(result).toMatchObject({ policyChanged: true, policySource: 'base' });
    expect(result.checks).toContainEqual(expect.objectContaining({ id: 'formal.session-completion-ownership', required: true, kind: 'manual' }));
  });
});

it('only bootstraps when the base policy is absent and warns on stderr and in JSON', () => {
  withRepo(({ write, commit, run }) => {
    write(policyPath, readPolicy());
    write('README.md', 'changed');
    commit();
    const result = run();
    expect(plan(result)).toMatchObject({ policySource: 'candidate-bootstrap', policyChanged: true, policyWarning: expect.stringContaining('BOOTSTRAP') });
    expect(result.stderr).toContain('BOOTSTRAP');
  }, true);
  withRepo(({ write, commit, run }) => {
    write(policyPath, 'invalid base policy');
    const base = commit();
    write(policyPath, readPolicy());
    commit();
    const result = run(['--base', base, '--candidate', 'HEAD']);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).not.toContain('BOOTSTRAP');
  });
});

it('embeds PR 776 discovery, keeping an empty selection required and explicitly not proof', () => {
  withRepo(({ cwd, write, commit, run }) => {
    write('src/main/feature.ts', 'changed');
    commit();
    const result = plan(run());
    expect(result.offlineSuites).toEqual({
      criterion: 'offline.changed-tests', base: git(cwd, 'rev-parse', 'develop'), mode: 'affected', reason: 'changed-files',
      suites: [], platform: process.platform, nodeVersion: process.version, vitestVersion: '0.0.0',
      note: 'empty selection is not behavioral proof',
    });
    expect(result.checks).toContainEqual(expect.objectContaining({ id: 'offline.changed-tests', required: true }));
  });
});

it('uses the merge-base diff and embeds nonempty discovery for the pinned base tip', () => {
  withRepo(({ cwd, write, commit, run }) => {
    git(cwd, 'switch', 'develop');
    write('package-lock.json', '{}');
    const base = commit();
    git(cwd, 'switch', 'feature');
    write('src/main/feature.ts', 'changed');
    const candidate = commit();
    write('node_modules/vitest/vitest.mjs', `
      import { writeFileSync } from 'node:fs';
      import { resolve } from 'node:path';
      const list = process.argv.find((arg) => arg.startsWith('--json='));
      writeFileSync(list.slice(7), JSON.stringify([{ file: resolve('tests/example.test.ts') }]));
    `);
    expect(plan(run())).toMatchObject({
      base, candidate, changed: ['src/main/feature.ts'], offlineSuites: { base, mode: 'affected', suites: ['tests/example.test.ts'] },
    });
  });
});

it('reports unavailable discovery for a dirty checkout or a different HEAD without reading local paths', () => {
  withRepo(({ cwd, write, commit, run }) => {
    write('src/main/feature.ts', 'committed');
    const candidate = commit();
    write('src/main/feature.ts', 'unstaged');
    write('package.json', '{}');
    git(cwd, 'add', 'package.json');
    write('untracked.txt', 'untracked');
    const dirty = plan(run(['--base', 'develop', '--candidate', candidate]));
    expect(dirty).toMatchObject({ changed: ['src/main/feature.ts'], offlineSuites: null, offlineSuitesUnavailable: expect.stringMatching(/dirty/i) });
    expect(dirty.checks).toContainEqual(expect.objectContaining({ id: 'offline.changed-tests', required: true }));
    git(cwd, 'restore', '--source=HEAD', '--staged', '--worktree', '--', '.');
    rmSync(path.join(cwd, 'untracked.txt'));
    git(cwd, 'switch', 'develop');
    expect(plan(run(['--base', 'develop', '--candidate', candidate]))).toMatchObject({
      changed: ['src/main/feature.ts'], offlineSuites: null, offlineSuitesUnavailable: expect.stringContaining('HEAD'),
    });
  });
});

it('blocks Windows and Electron checks unless their prerequisites are available', () => {
  withRepo(({ write, commit, run }) => {
    write('src/main/process-tracker.ts', 'changed');
    commit();
    expect(plan(run(['--base', 'develop', '--candidate', 'HEAD', '--available', ''])).missingPrerequisites).toEqual([
      { id: 'e2e.processes', blockedBy: ['electron-build'] },
      { id: 'windows.offline', blockedBy: ['windows'] },
    ]);
    expect(plan(run(['--base', 'develop', '--candidate', 'HEAD', '--available', 'windows,electron-build'])).missingPrerequisites).toEqual([]);
    expect(plan(run()).checks.find(({ id }) => id === 'windows.offline')?.status).toBe(process.platform === 'win32' ? 'selected' : 'blocked');
  });
});

it('returns exit 2 and no JSON for usage and Git errors', () => {
  withRepo(({ run }) => {
    for (const args of [[], ['--base', 'HEAD', '--candidate', 'no-such-commit'], ['--base', '--candidate', 'HEAD']]) {
      const result = run(args);
      expect(result.status).toBe(2);
      expect(result.stdout).toBe('');
    }
  });
});

it('plans real repo commits and checks maintained command references', () => {
  const head = git(root, 'rev-parse', 'HEAD');
  expect(createCheckPlan({ cwd: root, base: head, candidate: 'HEAD' })).toMatchObject({
    base: head, candidate: head, policySource: 'base', policyChanged: false, changed: [], checks: [],
  });
  const { rules, fallback } = JSON.parse(readPolicy());
  const { scripts } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const rule of [...rules, fallback]) {
    for (const { command, ifPresent } of rule.checks) {
      if (!command) continue;
      const words: string[] = command.split(' ');
      if (words[0] === 'npm') {
        const name = words[1] === 'run' ? words[2] : words[1];
        expect(scripts[name], command).toBeTypeOf('string');
      } else {
        expect(words[0], command).toBe('node');
        if (ifPresent) expect(words[1]).toBe(ifPresent);
        if (!ifPresent || existsSync(path.join(root, ifPresent))) expect(existsSync(path.join(root, words[1])), command).toBe(true);
      }
      for (const file of words.filter((arg) => arg.startsWith('tests/'))) {
        expect(existsSync(path.join(root, file)), command).toBe(true);
      }
    }
  }
});
