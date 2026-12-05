import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createCheckPlan, matchesPolicyGlob, type CheckPlan } from '../scripts/check-plan.mjs';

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

const staticChecks = ['static.build', 'static.lint', 'static.typecheck'];
const changedTests = ['offline.changed-tests'];
const toolingChecks = ['offline.full', ...staticChecks];
const rendererChecks = [...changedTests, 'review.e2e-coverage', ...staticChecks];

it.each([
  ['docs/EXAMPLE.md', ['review.prose']],
  ['.vocs/playbooks/feature-map.md', ['offline.playbook-skills']],
  ['resources/skills/vverify/SKILL.md', [...changedTests, 'offline.playbook-skills']],
  ['resources/skills/vverify/.x', [...changedTests, 'offline.playbook-skills']],
  ['tests/fixtures/example.md', changedTests],
  ['package.json', toolingChecks],
  ['package-lock.json', toolingChecks],
  ['vitest.config.ts', toolingChecks],
  ['tsconfig.test.json', toolingChecks],
  ['scripts/test-pr.mjs', ['offline.test-infrastructure', ...toolingChecks]],
  ['resources/skills/vcore/scripts/builders.mjs', [...changedTests, 'offline.playbook-skills', ...staticChecks, 'windows.builder']],
  ['resources/skills/vfeature/pi/builder-wake.ts', [...changedTests, 'offline.playbook-skills', ...staticChecks, 'windows.builder']],
  ['tests/playbook-builders-cleanup.test.ts', [...changedTests, ...staticChecks, 'windows.builder']],
  ['src/main/process-tracker.ts', ['e2e.processes', ...changedTests, 'offline.processes', ...staticChecks, 'windows.offline']],
  ['src/main/updater.ts', ['formal.updater-phases', 'live.packaged-update', ...changedTests, ...staticChecks]],
  ['tests/formal-updater-phases.test.ts', ['formal.updater-phases', ...changedTests, ...staticChecks]],


  ['src/main/store.ts', ['e2e.instructions', 'formal.session-completion-ownership', 'formal.session-store-persistence', 'formal.transcript-snapshot-floor', ...changedTests, ...staticChecks]],
  ['src/main/vocs-hub.ts', ['e2e.vocs-account', 'formal.hub-token-rotation', ...changedTests, ...staticChecks]],
  ['src/main/vocs-account.ts', ['e2e.vocs-account', 'formal.hub-token-rotation', ...changedTests, ...staticChecks]],
  ['tests/formal-hub-token-rotation.test.ts', ['formal.hub-token-rotation', ...changedTests, ...staticChecks]],
  ['src/main/mcp/oauth.ts', ['e2e.vocs-account', 'formal.oauth-grant-custody', ...changedTests, ...staticChecks]],
  ['tests/formal-oauth-grant-custody.test.ts', ['formal.oauth-grant-custody', ...changedTests, ...staticChecks]],
  ['src/main/control/journal.ts', ['e2e.remote', 'formal.control-journal-idempotency', ...changedTests, ...staticChecks]],
  ['relay/src/control-host.ts', ['e2e.remote', 'formal.relay-control-rpc', ...changedTests, 'offline.relay-do', ...staticChecks]],
  ['tests/formal-relay-control-rpc.test.ts', ['formal.relay-control-rpc', ...changedTests, ...staticChecks]],
  ['src/main/session-compaction.ts', ['formal.compaction-window',...changedTests, ...staticChecks]],
  ['tests/formal-compaction-window.test.ts', ['formal.compaction-window',...changedTests, ...staticChecks]],
  ['tests/formal-session-approvals.test.ts', ['formal.session-approvals', ...changedTests, ...staticChecks]],
  ['tests/formal-session-store-persistence.test.ts', ['formal.session-store-persistence', ...changedTests, ...staticChecks]],

  ['relay/src/pairing.ts', ['formal.relay-pairing', ...changedTests, 'offline.relay-do', ...staticChecks]],


  ['relay/src/devices.ts', ['e2e.remote', 'formal.relay-device-auth','formal.relay-pairing', ...changedTests, 'offline.relay-do', ...staticChecks]],
  ['tests/fake-relay.ts', ['formal.relay-device-auth',...changedTests, ...staticChecks]],


  ['src/main/util/fs.ts', ['formal.transcript-snapshot-floor', ...changedTests, ...staticChecks]],
  ['src/renderer/src/store/sessions-slice.ts', ['formal.transcript-snapshot-floor', ...rendererChecks]],
  ['src/renderer/src/styles.css', ['e2e.themes', 'e2e.ui-modes', 'offline.renderer-css-layers', ...rendererChecks]],
  ['src/renderer/src/components/nested/probe.css', ['offline.renderer-css-layers', ...rendererChecks]],
  ['src/renderer/public/probe.css', rendererChecks],
  ['src/renderer/src/components/settings/RemoteSection.tsx', ['e2e.remote', ...rendererChecks]],
  ['src/renderer/src/components/settings/AboutSection.tsx', ['live.packaged-update', ...rendererChecks]],
  ['src/main/remote/analytics-sync.ts', ['e2e.remote', 'e2e.web-dashboard', 'formal.analytics-sync',...changedTests, ...staticChecks]],
  ['tests/formal-analytics-sync.test.ts', ['formal.analytics-sync',...changedTests, ...staticChecks]],

  ['src/main/remote/terminal-streams.ts', ['e2e.remote', 'formal.remote-terminal-streams', ...changedTests, ...staticChecks]],
  ['src/shared/remote-terminal.ts', ['formal.remote-terminal-streams', ...changedTests, ...staticChecks]],
  ['src/main/remote/relay-url.ts', ['e2e.remote', ...changedTests, ...staticChecks]],
  ['src/main/remote/project.ts', ['e2e.remote', ...changedTests, ...staticChecks]],
  ['src/main/remote/types.ts', ['e2e.remote', ...changedTests, ...staticChecks]],
  ['src/main/harness/codex-app-server.ts', ['live.harness', 'formal.codex-turn-admission', 'formal.session-completion-ownership', ...changedTests, ...staticChecks]],
  ['src/main/harness/native/index.ts', ['live.harness', 'formal.session-completion-ownership', 'formal.native-steer-delivery', ...changedTests, ...staticChecks]],
  ['tests/formal-native-steer-delivery.test.ts', ['formal.native-steer-delivery', ...changedTests, ...staticChecks]],
  ['src/main/harness/pi.ts', ['live.harness', 'live.pi-integration', 'formal.session-completion-ownership', 'formal.pi-input-ordering', ...changedTests, ...staticChecks]],
  ['tests/formal-pi-input-ordering.test.ts', ['formal.pi-input-ordering', ...changedTests, ...staticChecks]],
] as const)('routes %s according to the coverage map', (file, ids) => {
  withRepo(({ write, commit, run }) => {
    write(file, 'changed\n');
    const candidate = commit();
    const result = plan(run());
    expect(result).toMatchObject({ version: 1, candidate, policySource: 'base', policyChanged: false, changed: [file], uncovered: [] });
    expect(result.checks.map(({ id }) => id)).toEqual([...ids].sort((a, b) => a < b ? -1 : a > b ? 1 : 0));
  });
});

it('routes a formal test file to its required suite command', () => {
  withRepo(({ write, commit, run }) => {
    write('tests/formal-analytics-sync.test.ts', 'changed\n');
    commit();
    expect(plan(run()).checks).toContainEqual(expect.objectContaining({
      id: 'formal.analytics-sync', kind: 'suite', required: true, command: 'node scripts/test-formal.mjs tests/formal-analytics-sync.test.ts',
    }));
  });
});

it('registers every formal check as a runnable suite and every formal test file in the policy', () => {
  type Rule = { id: string; paths: string[]; checks: { id: string; kind: string; required: boolean; command?: string }[] };
  const { rules } = JSON.parse(readPolicy()) as { rules: Rule[] };
  expect(existsSync(path.join(root, 'scripts/test-formal.mjs'))).toBe(true);
  const formal = rules.flatMap((rule) => rule.checks.filter(({ id }) => id.startsWith('formal.')).map((check) => ({ rule, check })));
  expect(formal.length).toBeGreaterThan(0);
  const named = new Set<string>();
  for (const { rule, check } of formal) {
    expect(check, check.id).toMatchObject({ kind: 'suite', required: true });
    const suite = check.command?.match(/^node scripts\/test-formal\.mjs (tests\/[\w.-]+\.test\.ts)$/)?.[1];
    expect(suite, `${check.id}: ${check.command}`).toBeTypeOf('string');
    expect(existsSync(path.join(root, suite!)), suite).toBe(true);
    // Editing the check itself must select it again.
    expect(rule.paths, check.id).toContain(suite);
    named.add(suite!);
  }
  const files = readdirSync(path.join(root, 'tests')).filter((name) => /^formal-.*\.test\.ts$/.test(name)).map((name) => `tests/${name}`);
  expect(files.length).toBeGreaterThan(0);
  expect(files.filter((suite) => !named.has(suite)), 'formal test files with no formal.* policy rule').toEqual([]);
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
    expect(result.checks).toContainEqual(expect.objectContaining({ id: 'formal.session-completion-ownership', required: true, kind: 'suite' }));
  });
});

it('reports selected candidate additions separately, without changing trusted requirements', () => {
  withRepo(({ write, commit, run }) => {
    const policy = JSON.parse(readPolicy());
    policy.rules.push({ id: 'new-docs', paths: ['docs/**'], checks: [
      { id: 'review.new', kind: 'manual', required: true, procedure: 'Review additions', needs: ['extra'] },
      { id: 'review.optional', kind: 'manual', required: false, procedure: 'Optional review' },
    ] });
    write(policyPath, JSON.stringify(policy));
    write('docs/EXAMPLE.md', 'changed');
    commit();
    const result = plan(run());
    expect(result).toMatchObject({ trusted: true, policyChanged: true, missingPrerequisites: [] });
    expect(result.checks.map(({ id }) => id)).not.toContain('review.new');
    expect(result.checks.map(({ id }) => id)).not.toContain('review.optional');
    expect(result.proposed).toEqual([
      { id: 'review.new', kind: 'manual', required: true, procedure: 'Review additions', status: 'blocked', blockedBy: ['extra'], reasons: [{ rule: 'new-docs', paths: ['docs/EXAMPLE.md'] }] },
      { id: 'review.optional', kind: 'manual', required: false, procedure: 'Optional review', status: 'selected', reasons: [{ rule: 'new-docs', paths: ['docs/EXAMPLE.md'] }] },
    ]);
  });
});

it('only bootstraps when the base policy is absent and warns on stderr and in JSON', () => {
  withRepo(({ write, commit, run }) => {
    write(policyPath, readPolicy());
    write('README.md', 'changed');
    commit();
    const result = run();
    expect(plan(result)).toMatchObject({ policySource: 'candidate-bootstrap', trusted: false, policyChanged: true, proposed: [], policyWarning: expect.stringContaining('BOOTSTRAP') });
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
    expect(dirty.checks).toContainEqual(expect.objectContaining({ id: 'offline.changed-tests', required: true, offlineSuitesUnavailable: dirty.offlineSuitesUnavailable }));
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

it.each([
  ['src/main/terminal.ts', true, false],
  ['src/renderer/src/components/TerminalPanel.tsx', true, undefined],
  ['src/renderer/src/components/settings/TerminalSection.tsx', true, undefined],
  ['src/renderer/src/terminal/host.ts', true, undefined],
  ['src/renderer/src/terminal/xterm.css', true, undefined],
  ['src/main/harness/spawn.ts', false, false],
] as const)('routes %s without requiring release-tier Windows offline', (file, terminal, windowsRequired) => {
  withRepo(({ write, commit, run }) => {
    write(file, 'changed');
    commit();
    const result = plan(run(['--base', 'develop', '--candidate', 'HEAD', '--available', 'electron-build']));
    expect(result.checks.find(({ id }) => id === 'windows.offline')?.required).toBe(windowsRequired);
    expect(result.missingPrerequisites.map(({ id }) => id)).not.toContain('windows.offline');
    if (terminal) {
      expect(result.checks).toContainEqual(expect.objectContaining({ id: 'e2e.terminal', required: true, status: 'selected' }));
    }
  });
});

it('selects a runnable local Windows Builder check', () => {
  withRepo(({ write, commit, run }) => {
    write('tests/playbook-builders.test.ts', 'changed');
    commit();
    expect(plan(run(['--base', 'develop', '--candidate', 'HEAD', '--available', ''])).checks)
      .toContainEqual(expect.objectContaining({ id: 'windows.builder', blockedBy: ['windows'], command: expect.stringContaining('tests/playbook-builders.test.ts') }));
  });
});

it.each(['scripts/check-plan.mjs', 'scripts/test-changed-scope.mjs', 'vitest.config.ts', 'vitest.relay.config.ts'])('flags planner input changes to %s', (file) => {
  withRepo(({ write, commit, run }) => {
    write(file, 'changed');
    write('src/main/feature.ts', 'changed');
    commit();
    expect(plan(run())).toMatchObject({ plannerChanged: true, offlineSuites: null, offlineSuitesUnavailable: expect.stringMatching(/planner/i) });
  });
});

it('keeps the trusted policy floor and withholds discovery when the exact selector changes, with or without CSS', () => {
  withRepo(({ write, commit, run }) => {
    const selector = 'scripts/test-changed-selected.mjs';
    write(selector, 'throw new Error("do not run the candidate selector");');
    commit();
    const only = plan(run());
    expect(only).toMatchObject({ plannerChanged: true, trusted: true, changed: [selector], offlineSuites: null });
    expect(only.checks.map(({ id }) => id)).toEqual(['offline.full', 'offline.test-infrastructure', ...staticChecks]);

    write('src/renderer/src/styles.css', '/* CSS change */');
    commit();
    const mixed = plan(run());
    expect(mixed).toMatchObject({ plannerChanged: true, offlineSuites: null, offlineSuitesUnavailable: expect.stringMatching(/planner/i) });
    expect(mixed.checks).toContainEqual(expect.objectContaining({
      id: 'offline.changed-tests', required: true, offlineSuitesUnavailable: mixed.offlineSuitesUnavailable,
    }));
    expect(mixed.checks).toContainEqual(expect.objectContaining({
      id: 'offline.renderer-css-layers', required: true, command: `node ${selector} --css-layers`,
    }));
  });
});

it('runs the base planner copied outside the repo with --repo', () => {
  withRepo(({ cwd, write, commit }) => {
    copyFileSync(path.join(root, 'scripts/check-plan.mjs'), path.join(cwd, 'scripts/check-plan.mjs'));
    const base = commit();
    write('scripts/check-plan.mjs', 'throw new Error("not the base planner");');
    write('docs/EXAMPLE.md', 'changed');
    const candidate = commit();
    const outside = mkdtempSync(path.join(tmpdir(), 'vocs trusted planner-'));
    try {
      const copy = path.join(outside, 'base-planner.mjs');
      writeFileSync(copy, git(cwd, 'show', `${base}:scripts/check-plan.mjs`));
      expect(plan(spawnSync(process.execPath, [copy, '--repo', cwd, '--base', base, '--candidate', candidate], {
        cwd: outside, encoding: 'utf8', timeout: 15_000,
      }))).toMatchObject({ base, candidate, plannerChanged: true, trusted: true, changed: ['docs/EXAMPLE.md', 'scripts/check-plan.mjs'] });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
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

it('matches tracked files for every rule glob in the real repo', () => {
  const tracked = git(root, 'ls-files', '-z').split('\0').filter(Boolean);
  const { rules } = JSON.parse(readPolicy()) as { rules: { id: string; paths: string[] }[] };
  const dead = rules.flatMap(({ id, paths }) => paths.filter((glob) =>
    !tracked.some((file) => matchesPolicyGlob(file, glob))).map((glob) => `${id}: ${glob}`));
  expect(dead).toEqual([]);
});

it('selects the documented flow checks for tracked coverage-map paths', () => {
  const { rules } = JSON.parse(readPolicy()) as { rules: { paths: string[]; checks: { id: string }[] }[] };
  const tracked = new Set(git(root, 'ls-files', '-z').split('\0'));
  const examples = {
    'e2e.files': ['src/renderer/src/components/FilePreviewPane.tsx', 'src/main/workspace-files.ts', 'src/main/search.ts', 'src/renderer/src/components/ImageLightbox.tsx', 'src/renderer/src/panes.ts'],
    'e2e.session-view': ['src/main/housekeep-worktrees.ts', 'src/main/keep-awake.ts', 'src/main/session-title.ts', 'src/renderer/src/desktop-focus.ts', 'src/renderer/src/components/OnboardingWizard.tsx', 'src/renderer/src/components/Header.tsx', 'src/main/shared-skills.ts'],
    'e2e.skill-sync': ['src/main/skill-pack.ts', 'src/renderer/src/components/SkillPackControls.tsx'],
    'e2e.git': ['src/renderer/src/git-panel-cache.ts', 'src/main/session-git-state.ts', 'src/renderer/src/components/Transcript.tsx', 'src/main/handlers/git-fs.ts'],
    'e2e.context-menu': ['src/renderer/src/components/ContextMenu.tsx'],
    'e2e.vision': ['src/renderer/src/attachments.tsx', 'src/main/runtime.ts', 'src/renderer/src/components/analytics/AnalyticsView.tsx'],
    'e2e.models': ['src/renderer/src/capabilities.tsx', 'src/main/harness/antigravity.ts', 'src/renderer/src/components/HarnessSetup.tsx', 'src/renderer/src/components/SessionControls.tsx'],
    'e2e.doctor': ['src/renderer/src/components/composer/slash-commands.ts'],
    'e2e.harness-setup': [
      'src/main/harness-setup.ts', 'src/main/runtime.ts', 'src/shared/setup-steps.ts',
      'src/renderer/src/components/OnboardingProvider.tsx', 'src/renderer/src/components/OnboardingWizard.tsx',
      'src/renderer/src/components/setup/SetupChecklist.tsx', 'src/renderer/src/components/settings/HarnessesSection.tsx',
    ],
    'e2e.goal': ['src/main/session-goal.ts', 'src/shared/goal-driver.ts', 'src/renderer/src/components/RightPanel.tsx'],
    'e2e.shared-skills': ['src/main/handlers/shared-skills.ts'],
    'e2e.harness-commands': ['src/shared/harness-commands.ts'],
    'e2e.usage': ['src/renderer/src/components/SubscriptionUsage.tsx'],
    'e2e.layout': ['src/renderer/src/settings-catalog.ts', 'src/renderer/src/components/settings/SoundSection.tsx', 'src/renderer/src/components/RightPanel.tsx', 'src/renderer/src/components/VocsAccountSettings.tsx'],
    'e2e.notification-sounds': ['src/main/session-notification-sound.ts'],
    'e2e.themes': ['src/shared/themes.ts'],
    'e2e.typography': ['src/shared/typography.ts', 'src/renderer/src/theme.ts', 'src/main/index.ts'],
    'e2e.ui-modes': ['src/shared/ui-modes.ts', 'src/renderer/src/ui-zen.css', 'src/renderer/src/ui-mode.ts'],
    'e2e.transcript': ['src/main/harness/permissions.ts', 'src/renderer/src/transcript-window.ts', 'src/renderer/src/mermaid-diagrams.ts', 'src/renderer/src/markdown.ts'],
    'e2e.antigravity-turn': ['src/main/harness/permissions.ts', 'src/main/harness/antigravity.ts'],
    'live.pi-integration': ['src/main/harness/permissions.ts', 'src/main/harness/pi.ts'],
    'live.approval': ['src/main/harness/permissions.ts'],
    'e2e.instructions': ['src/main/harness-setup.ts', 'src/main/app-instructions.ts', 'src/main/harness/system-prompt.ts', 'src/main/session-manager.ts', 'src/main/chat-import.ts', 'src/main/store.ts'],
    'offline.changed-tests': ['scripts/verify-evidence.mjs', 'src/shared/harness-meta.ts', 'src/main/mcp/oauth.ts', 'src/shared/remote-terminal.ts'],
    'live.vox-bot': ['resources/pi/vocs-code-vesta.ts'],
    'live.packaged-update': ['src/renderer/src/components/settings/AboutSection.tsx'],
    'e2e.pi-settings': ['src/main/pi-config.ts'],
    'e2e.subagents': ['src/renderer/src/components/SubagentsTab.tsx', 'src/renderer/src/components/RightPanel.tsx'],
    'e2e.knowledge': ['resources/mcp/vocs-memory.mjs', 'src/renderer/src/components/KnowledgeTab.tsx'],
    'e2e.vocs-account': ['src/main/vocs-account.ts', 'src/main/secrets.ts', 'src/main/vocs-hub.ts', 'src/main/mcp/oauth.ts'],
    'e2e.remote': ['src/main/control/windows-pipe.ts', 'src/main/session-manager.ts', 'relay/src/routes.ts', 'relay/src/web-client.ts'],
    'windows.offline': ['src/main/control/windows-pipe.ts'],
    'offline.relay-do': ['vitest.relay.config.ts', 'relay/src/hub.ts'],
    'live.deployed-relay': ['relay/src/hub.ts'],
    'e2e.web-dashboard': ['src/renderer/src/components/analytics/AnalyticsView.tsx', 'src/renderer/src/components/analytics/env.tsx', 'src/shared/analytics/snapshot.ts'],
    'offline.test-infrastructure': ['scripts/pr-test-files.json'],
    'offline.static-checks': ['scripts/static-budget.json'],
    'e2e.split': ['src/renderer/src/panes.ts', 'src/renderer/src/components/SessionPanes.tsx', 'src/renderer/src/store.ts'],
    'e2e.processes': ['src/shared/processes.ts'],
    'e2e.dictation': ['src/main/dictation/local.ts', 'src/renderer/src/dictation.ts', 'src/renderer/src/components/VoiceSettings.tsx'],
    'review.e2e-coverage': ['src/renderer/src/App.tsx'],
  };
  const missing = Object.entries(examples).flatMap(([id, files]) => files.flatMap((file) => {
    if (!tracked.has(file)) return [`${file} is not tracked`];
    return rules.some((rule) => rule.paths.some((glob) => matchesPolicyGlob(file, glob)) && rule.checks.some((check) => check.id === id))
      ? [] : [`${file} does not select ${id}`];
  }));
  expect(missing).toEqual([]);
});

it('plans real repo commits and checks maintained command references', () => {
  const head = git(root, 'rev-parse', 'HEAD');
  expect(createCheckPlan({ cwd: root, base: head, candidate: 'HEAD' })).toMatchObject({
    base: head, candidate: head, policySource: 'base', trusted: true, policyChanged: false, plannerChanged: false,
    empty: true, note: 'no changed paths; nothing selected is not proof', changed: [], checks: [], proposed: [],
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
