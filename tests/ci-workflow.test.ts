import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { fullRunReason } from '../scripts/test-changed-scope.mjs';

const root = path.resolve(import.meta.dirname, '..');
const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const prFiles = JSON.parse(readFileSync(path.join(root, 'scripts/pr-test-files.json'), 'utf8')) as string[];
function job(name: string) {
  const start = workflow.indexOf(`  ${name}:\n`);
  expect(start, `CI job ${name} exists`).toBeGreaterThanOrEqual(0);
  const body = workflow.slice(start + name.length + 4);
  const next = body.search(/^  [\w-]+:\n/m);
  return body.slice(0, next < 0 ? undefined : next);
}

/** The CI runs the workflow can see, as the `github` context fields its conditions read. */
const runs = {
  'a PR into develop': { event_name: 'pull_request', ref: 'refs/pull/1/merge', base_ref: 'develop' },
  'a push to develop': { event_name: 'push', ref: 'refs/heads/develop', base_ref: '' },
  'a PR into master': { event_name: 'pull_request', ref: 'refs/pull/2/merge', base_ref: 'master' },
  'a push to master': { event_name: 'push', ref: 'refs/heads/master', base_ref: '' },
  'a manual dispatch': { event_name: 'workflow_dispatch', ref: 'refs/heads/develop', base_ref: '' }
} as const;
type Run = keyof typeof runs;
const releaseTierRuns: Run[] = ['a push to develop', 'a PR into master', 'a push to master', 'a manual dispatch'];

/** Evaluate a one-line Actions condition over `github.event_name/ref/base_ref` and `always()`. */
function evaluate(condition: string, run: Run): boolean {
  const expr = condition.trim().replace(/^\$\{\{\s*([^]*?)\s*\}\}$/, '$1').replace(/^"([^]*)"$/, '$1');
  const ctx = runs[run];
  const js = expr
    .replace(/github\.(event_name|base_ref|ref)\b/g, (_, field: keyof typeof ctx) => JSON.stringify(ctx[field]))
    .replace(/always\(\)/g, 'true')
    .replace(/([!=])=/g, '$1==');
  expect(js, `only github.* comparisons in: ${condition}`).toMatch(/^[\s"'\w/.!&|()=-]*$/);
  // oxlint-disable-next-line typescript/no-implied-eval -- sandboxed allowlisted GitHub Actions expression evaluator
  return Boolean(new Function(`return (${js});`)());
}

function stepOf(body: string, name: string): string {
  const steps = body.split(/^ {6}- /m);
  const step = steps.find((entry) => entry.startsWith(`name: ${name}\n`));
  expect(step, `step ${name} exists`).toBeDefined();
  return step ?? '';
}

/** The `if:` of a job (indent 4) or a named step (indent 8), joining a folded `>-` block. */
function conditionOf(body: string, step?: string): string | undefined {
  const scope = step ? stepOf(body, step) : body;
  const indent = step ? ' {8}' : ' {4}';
  const match = new RegExp(`^${indent}if: *(>-\\n((?:${indent} {2}.*\\n)+)|.*)`, 'm').exec(scope);
  if (!match) return undefined;
  return match[2] ? match[2].split('\n').map((line) => line.trim()).join(' ') : match[1];
}

describe('CI tier boundaries', () => {
  it.each(Object.keys(runs) as Run[])('%s takes exactly one test tier in the offline test shards', (run) => {
    const gate = job('offline-tests');
    const focused = evaluate(conditionOf(gate, 'Focused develop regression suite')!, run);
    const full = evaluate(conditionOf(gate, 'Full offline suite')!, run);
    expect(full).toBe(releaseTierRuns.includes(run));
    expect(focused).toBe(!full);
    expect(evaluate(conditionOf(gate, 'Summarize focused test timings')!, run)).toBe(focused);
    expect(evaluate(conditionOf(gate, 'Summarize full test timings')!, run)).toBe(full);
  });

  it.each(['e2e-shards', 'e2e', 'windows-offline', 'packaged-smoke'])('runs release-tier job %s on develop pushes, master and dispatch, never on a develop PR', (name) => {
    const condition = conditionOf(job(name))!;
    for (const run of Object.keys(runs) as Run[]) expect(evaluate(condition, run), `${name} on ${run}`).toBe(releaseTierRuns.includes(run));
  });

  it('skips no release-tier job on master pushes or dispatch, which the release tag gate requires', () => {
    for (const [name, body] of jobsOf('ci.yml')) {
      if (name === 'windows-builders') continue; // develop PR only
      const condition = conditionOf(body);
      if (!condition) continue;
      expect(evaluate(condition, 'a push to master'), name).toBe(true);
      expect(evaluate(condition, 'a manual dispatch'), name).toBe(true);
    }
  });

  it('runs the focused Windows Builder tests only for applicable develop PRs', () => {
    const builders = job('windows-builders');
    expect(builders).toContain('runs-on: windows-latest');
    for (const run of Object.keys(runs) as Run[]) {
      expect(evaluate(conditionOf(builders)!, run), run).toBe(run === 'a PR into develop');
    }
    expect(builders).toContain('fetch-depth: 0');
    const scope = stepOf(builders, 'Check Builder lifecycle scope');
    expect(scope).toContain('id: scope');
    expect(scope).toContain('PR_BASE_SHA: ${{ github.event.pull_request.base.sha }}');
    expect(scope).toContain('git merge-base "$PR_BASE_SHA" HEAD');
    expect(scope).toContain('git diff --name-only -z --no-renames "$base" HEAD | node scripts/builder-lifecycle-scope.mjs >> "$GITHUB_OUTPUT"');
    expect(conditionOf(builders, 'Builder lifecycle not applicable')).toBe("steps.scope.outputs.run == 'false'");
    expect(stepOf(builders, 'Builder lifecycle not applicable')).toContain('echo "Windows Builder lifecycle: not applicable"');
    expect(conditionOf(builders, 'Run Builder lifecycle tests')).toBe("steps.scope.outputs.run == 'true'");
    const tests = stepOf(builders, 'Run Builder lifecycle tests');
    expect(tests).toContain('node scripts/builder-lifecycle-scope.mjs --files');
    expect(tests).toContain('npx vitest run "${suites[@]}" --no-file-parallelism --reporter=default --reporter=json --outputFile="$report"');
    expect(tests).toContain('node scripts/test-report-check.mjs "$report" "${suites[@]}"');
  });

  it('lets an in-flight develop release tier finish but cancels superseded runs elsewhere', () => {
    const condition = /^ {2}cancel-in-progress: *(.+)$/m.exec(workflow)![1];
    for (const run of Object.keys(runs) as Run[]) expect(evaluate(condition, run), run).toBe(run !== 'a push to develop');
    expect(workflow).toContain('group: ci-${{ github.ref }}');
  });

  it('keeps the develop gate on typecheck, build, and a bounded allowlist with no-skip evidence', () => {
    const gate = job('offline-tests');
    const fixed = job('static');
    expect(fixed).toContain('npm run typecheck');
    expect(fixed).toContain('npm run lint');
    expect(gate).toContain('npm run test:pr');
    expect(readFileSync(path.join(root, 'scripts/test-pr.mjs'), 'utf8')).toContain('test-report-check.mjs');
    expect(fixed).toContain('npm run build');
    expect(prFiles.length).toBeGreaterThanOrEqual(10);
    expect(new Set(prFiles).size).toBe(prFiles.length);
    expect(prFiles.every((file) => file.startsWith('tests/') && !file.startsWith('tests/e2e.'))).toBe(true);
    expect(prFiles.every((file) => existsSync(path.join(root, file)))).toBe(true);
    expect(prFiles).toEqual(expect.arrayContaining([
      'tests/review-fixes.test.ts', 'tests/mcp-oauth.test.ts', 'tests/mcp-oauth-transport-race.test.ts', 'tests/vocs-account.test.ts', 'tests/vocs-account-settings.test.tsx', 'tests/session-resume.test.ts',
      'tests/relay-core.test.ts', 'tests/qr.test.ts', 'tests/web-dashboard.test.tsx', 'tests/workspace-files.test.ts'
    ]));
    expect(gate).toContain('name: Full offline suite');
  });

  it('adds the diff\'s affected tests to the develop PR gate, with history to find the merge base', () => {
    const gate = job('offline-tests');
    expect(gate).toMatch(/uses: actions\/checkout@\S+ # v[\d.]+\n {8}with:\n(?: {10}#.*\n)* {10}fetch-depth: 0\n/);
    const script = readFileSync(path.join(root, 'scripts/test-pr.mjs'), 'utf8');
    expect(script).toContain("'--changed', base");
    expect(script).toContain("process.env.VOCS_CODE_TEST_BASE || 'origin/develop'");
    expect(script).toMatch(/const DEFAULT_AFFECTED_CAP = \d+;/);
    expect(script).toContain('fullRunReason(changed)');
    expect(script).toContain('check(extraReport, extras)');
  });

  it('rechecks title and description edits in required CI even when the PR head does not change', () => {
    const trigger = /^ {2}pull_request:\n((?: {4}.*\n)+)/m.exec(workflow)?.[1] ?? '';
    const types = /^ {4}types: \[([^\]]+)\]$/m.exec(trigger)?.[1];
    expect(trigger).toContain('branches: [develop, master]');
    expect(types?.split(',').map((action) => action.trim())).toEqual(['opened', 'synchronize', 'reopened', 'edited']);
    expect(workflow).not.toMatch(/^ {2}pull_request_target:/m);
  });

  it('checks develop PR text without exporting metadata or re-linting release history', () => {
    const fixed = job('static');
    const step = stepOf(fixed, 'PR text');
    expect(step).toMatch(/^ {8}run: node scripts\/check-pr-text\.mjs --github-event$/m);
    expect(step).not.toMatch(/^ {8}(?:env|continue-on-error):/m);
    expect(fixed).toMatch(/uses: actions\/checkout@\S+ # v[\d.]+\n {8}with:\n(?: {10}#.*\n)* {10}fetch-depth: 0\n/);
    for (const run of Object.keys(runs) as Run[]) {
      expect(evaluate(conditionOf(fixed, 'PR text') ?? 'true', run), run).toBe(runs[run].event_name === 'pull_request' && runs[run].base_ref === 'develop');
    }
    expect(needsOf(job('gate'))).toContain('static');
  });

  it('keeps the full offline and no-provider E2E suites in their release-tier jobs', () => {
    expect(job('offline-tests')).toContain('npm test --');
    expect(job('e2e-shards')).toContain('npm run test:e2e:ci');
  });

  it('runs every offline file with a Windows-only case in the Windows offline job, found from the gates', () => {
    const windows = job('windows-offline');
    expect(windows).toContain('run: node scripts/test-windows-offline.mjs');
    expect(windows).toContain('VOCS_CODE_TEST_REPORT: ${{ runner.temp }}/windows-offline-report.json');
    // No hand-kept list that drifts from the gates.
    expect(windows).not.toMatch(/tests\/[\w.-]+\.test\.tsx?/);
    const runner = readFileSync(path.join(root, 'scripts/test-windows-offline.mjs'), 'utf8');
    expect(runner).toContain('windowsOfflineFiles(root)');
    expect(runner).toContain("'test-report-check.mjs'");
  });
});

describe('sharded suites keep the required checks', () => {
  /** The status checks the branch rulesets require, by CI display name. */
  const required = ['typecheck · test · build (ubuntu)', 'e2e, no provider credit (windows)', 'Windows ownership and recovery (offline)', 'Windows packaged-app smoke (offline)'];

  it.each(required)('reports "%s" from exactly one job with no matrix, so the name never gains a suffix', (check) => {
    const owners = [...jobsOf('ci.yml')].filter(([, body]) => new RegExp(`^ {4}name: ${check.replace(/[().]/g, '\\$&')}$`, 'm').test(body));
    expect(owners.map(([name]) => name)).toHaveLength(1);
    expect(owners[0][1]).not.toContain('matrix');
  });

  it.each([
    ['gate', ['static', 'offline-tests']],
    ['e2e', ['e2e-shards']]
  ])('%s passes only when every job it stands for passed, and never skips because one failed', (name, parts) => {
    const body = job(name);
    expect(needsOf(body)).toEqual(parts);
    // A skipped required check counts as passing, so the aggregate must run after a failed need.
    expect(conditionOf(body)).toMatch(/^"?always\(\)/);
    expect(body).toContain("RESULTS: ${{ join(needs.*.result, ' ') }}");
    expect(body).toContain('[ -n "$RESULTS" ] || exit 1');
    expect(body).toContain('for result in $RESULTS; do [ "$result" = success ] || exit 1; done');
    expect(body).not.toContain('continue-on-error');
  });

  it.each([
    ['offline-tests', 3],
    ['e2e-shards', 4]
  ])('%s runs every one of its %i shards to the end, each named, reported and uploaded separately', (name, total) => {
    const body = job(name);
    expect(body).toContain(`shard: [${Array.from({ length: total }, (_, i) => i + 1).join(', ')}]`);
    expect(body).toContain('fail-fast: false');
    expect(body).toContain(`\${{ matrix.shard }}/${total})`);
    // Every shard spec in the job names the same total, and artifacts never collide across shards.
    for (const spec of body.match(/\$\{\{ matrix\.shard \}\}\/\d+/g) ?? []) expect(spec).toBe(`\${{ matrix.shard }}/${total}`);
    for (const artifact of body.match(/^ {10}name: .+$/gm) ?? []) expect(artifact).toContain('${{ matrix.shard }}');
    // The shard reaches only the runner step, never the whole job, so spawned test children don't inherit it.
    expect(body).not.toMatch(/^ {4}env:/m);
  });

  it('hands every test runner step its shard, so no shard runs its whole tier', () => {
    const offline = job('offline-tests');
    expect(stepOf(offline, 'Focused develop regression suite')).toMatch(/run: npm run test:pr\n {8}env:\n(?: {10}.*\n)* {10}VOCS_CODE_TEST_SHARD: \$\{\{ matrix\.shard \}\}\/3\n/);
    expect(stepOf(offline, 'Full offline suite')).toContain('files=$(node scripts/test-shard.mjs offline "${{ matrix.shard }}/3")\n          npm test -- $files ');
    const e2e = job('e2e-shards').split(/^ {6}- /m).find((step) => step.startsWith('run: npm run test:e2e:ci\n'));
    expect(e2e).toMatch(/ {10}VOCS_CODE_TEST_SHARD: \$\{\{ matrix\.shard \}\}\/4\n/);
  });
});

const workflowDir = path.join(root, '.github/workflows');
const readWorkflow = (file: string) => readFileSync(path.join(workflowDir, file), 'utf8').replace(/\r\n/g, '\n');

/** Top-level jobs of a workflow, keyed by id, each mapped to its indented body. */
function jobsOf(file: string): Map<string, string> {
  const text = readWorkflow(file);
  const start = text.indexOf('\njobs:\n');
  expect(start, `${file} has a jobs: block`).toBeGreaterThanOrEqual(0);
  const jobs = new Map<string, string>();
  const parts = text.slice(start + '\njobs:\n'.length).split(/^ {2}([\w-]+):\n/m);
  for (let i = 1; i < parts.length; i += 2) jobs.set(parts[i], parts[i + 1]);
  return jobs;
}

function needsOf(body: string): string[] {
  const match = /^ {4}needs: *(\[[^\]]*\]|[\w-]+)/m.exec(body);
  if (!match) return [];
  return match[1].replace(/[[\]]/g, '').split(',').map((name) => name.trim()).filter(Boolean);
}

describe('release tag gate', () => {
  const gate = readWorkflow('verify-release-tag.yml');

  it.each([
    ['release.yml', ['build', 'publish']],
    ['deploy-relay.yml', ['deploy']]
  ])('%s runs verify-tag first and every build/deploy job needs it and builds its verified SHA', (file, expected) => {
    const jobs = jobsOf(file);
    const verify = jobs.get('verify-tag');
    expect(verify, `${file} has a verify-tag job`).toBeDefined();
    expect(verify).toContain('uses: ./.github/workflows/verify-release-tag.yml');
    expect(verify).toMatch(/permissions:\n {6}actions: read\n {6}contents: read\n/);
    const others = [...jobs.keys()].filter((name) => name !== 'verify-tag');
    expect(others).toEqual(expected);
    for (const name of others) {
      const body = jobs.get(name)!;
      expect(needsOf(body), `${file} job ${name} needs verify-tag`).toContain('verify-tag');
      // Every checkout builds the verified commit, never whatever the tag points at by then.
      const checkouts = body.match(/uses: actions\/checkout@.*(\n {8,}.*)*/g) ?? [];
      expect(checkouts.length).toBeGreaterThan(0);
      for (const step of checkouts) expect(step).toContain('ref: ${{ needs.verify-tag.outputs.sha }}');
    }
  });

  it('gates manual runs the same way: release.yml verifies the dispatched tag input', () => {
    const verify = jobsOf('release.yml').get('verify-tag')!;
    expect(verify).toContain('tag: ${{ inputs.tag || github.ref_name }}');
    expect(verify).not.toMatch(/^ {4}if:/m);
    expect(readWorkflow('release.yml')).toContain('workflow_dispatch:');
  });

  it('keeps the relay deploy behind its protected environment and on tags only', () => {
    const jobs = jobsOf('deploy-relay.yml');
    expect(jobs.get('deploy')).toContain('environment: relay-production');
    expect(jobs.get('deploy')).toContain("if: startsWith(github.ref, 'refs/tags/v')");
    expect(jobs.get('verify-tag')).toContain('tag: ${{ github.ref_name }}');
    expect(readWorkflow('deploy-relay.yml')).toContain('workflow_dispatch:');
  });

  it('is callable only, with least-privilege token scopes', () => {
    expect(gate).toMatch(/^on:\n {2}workflow_call:\n/m);
    expect(gate).not.toMatch(/^ {2}(push|pull_request|workflow_dispatch|schedule):/m);
    expect(gate).not.toMatch(/: write$/m);
    expect(gate).toContain('value: ${{ jobs.verify.outputs.sha }}');
  });

  it('peels annotated tags and rejects a tag that moved after the run started', () => {
    expect(gate).toContain('repos/$REPO/git/ref/tags/$TAG');
    expect(gate).toContain('repos/$REPO/git/tags/$sha');
    expect(gate).toContain('[ "$type" != commit ]');
    expect(gate).toContain('Tag $TAG moved since this run started');
    // Workflow input reaches the script only through env, never interpolated into it.
    expect(gate).toContain('TAG: ${{ inputs.tag }}');
    expect(gate).not.toMatch(/run: \|[^]*\$\{\{ inputs\./);
  });

  it('requires the commit on master', () => {
    expect(gate).toContain("'+refs/heads/master:refs/remotes/origin/master' \"$SHA\"");
    expect(gate).toContain('git merge-base --is-ancestor "$SHA" refs/remotes/origin/master');
  });

  it('requires a successful CI run on the exact commit from a master push or a manual dispatch, waiting a bounded time', () => {
    expect(gate).toContain('repos/$REPO/actions/workflows/ci.yml/runs');
    expect(gate).toContain('-f head_sha="$SHA"');
    expect(gate).toContain('select((.event == "push" and .head_branch == "master") or .event == "workflow_dispatch")');
    expect(gate).toContain('select(.status == "completed" and .conclusion == "success")');
    expect(gate).toContain('select(.conclusion != "success")');
    expect(gate).toMatch(/CI_WAIT_MINUTES: '\d+'/);
    expect(gate).toMatch(/timeout-minutes: \d+/);
    expect(readWorkflow('ci.yml')).toMatch(/^name: CI$/m);
  });

  it('exempts only the skipped Windows Builder job under its CI display name', () => {
    const builderName = /^ {4}name: (.+)$/m.exec(job('windows-builders'))?.[1];
    expect(builderName).toBeDefined();
    const exemptNames = [...gate.matchAll(/select\(\.name != "([^"]+)" or \.conclusion != "skipped"\)/g)]
      .map((match) => match[1]);
    expect(exemptNames).toEqual([builderName]);
  });
});

describe('draft-first release publication', () => {
  const release = readWorkflow('release.yml');
  const jobs = jobsOf('release.yml');

  it('serializes the whole workflow per tag without cancelling an in-flight publisher', () => {
    expect(release).toContain('group: release-${{ inputs.tag || github.ref_name }}');
    expect(release).toContain('cancel-in-progress: false');
  });

  it('builds read-only with updater metadata but no publication credential', () => {
    const build = jobs.get('build')!;
    expect(build).toContain('contents: read');
    expect(build).not.toContain('contents: write');
    expect(build).not.toMatch(/GH_TOKEN|GITHUB_TOKEN|secrets\./);
    expect(build).toContain('--publish never');
    expect(build).not.toContain('--publish always');
    expect(build).toContain('node scripts/release-artifacts.mjs identity');
    expect(build).toContain('node scripts/release-artifacts.mjs stage');
    expect(build).toContain('persist-credentials: false');
    expect(build).toContain('name: release-${{ matrix.platform }}');
    expect(build).toContain('overwrite: true');
    expect(build).not.toContain('github.run_attempt');
    expect(build).toContain('if-no-files-found: error');
    expect(build).toContain('path: release-bundle/');
    for (const platform of ['windows', 'macos', 'linux']) expect(build).toContain(`platform: ${platform}`);
  });

  it('attests validated build bytes before transfer, with no release-write permission', () => {
    const build = jobs.get('build')!;
    expect(build).toContain('id-token: write');
    expect(build).toContain('attestations: write');
    expect(build).toContain('RELEASE_WORKFLOW_SHA: ${{ github.workflow_sha }}');
    expect(build.indexOf('node scripts/release-artifacts.mjs identity')).toBeLessThan(build.indexOf('npx electron-vite build'));
    expect(build.indexOf('node scripts/release-artifacts.mjs stage')).toBeLessThan(build.indexOf('uses: actions/attest-build-provenance@'));
    expect(build.indexOf('uses: actions/attest-build-provenance@')).toBeLessThan(build.indexOf('uses: actions/upload-artifact@'));
    expect(build).toContain('subject-path: release-bundle/*');
    expect(jobs.get('publish')).not.toMatch(/id-token: write|attestations: write/);
  });

  it('has one publisher that needs all build legs and the verified tag, and downloads three separate bundles', () => {
    const publish = jobs.get('publish')!;
    expect(publish).toBeDefined();
    expect(needsOf(publish)).toEqual(['verify-tag', 'build']);
    expect(publish).toContain('contents: write');
    expect(publish).toContain('node scripts/publish-release.mjs');
    expect(publish).toContain('GH_TOKEN: ${{ github.token }}');
    for (const platform of ['windows', 'macos', 'linux']) {
      expect(publish).toContain(`name: release-${platform}`);
      expect(publish).toContain(`path: release-bundles/${platform}`);
    }
    expect(publish).not.toMatch(/merge-multiple: true|--clobber|release create/);
  });

  it('keeps automatic tools from exposing an incomplete public release', () => {
    expect(readWorkflow('release-please.yml')).toContain('skip-github-release: true');
    const builder = readFileSync(path.join(root, 'electron-builder.yml'), 'utf8');
    expect(builder).toMatch(/publish:\s*\n\s+provider: github\s*\n\s+releaseType: draft/);
    expect(prFiles).toEqual(expect.arrayContaining(['tests/release-artifacts.test.ts', 'tests/release-publish.test.ts']));
  });
});

describe('workflow action pins', () => {
  const files = readdirSync(workflowDir).filter((file) => /\.ya?ml$/.test(file));

  const usesOf = (file: string) => [...readWorkflow(file).matchAll(/^\s*(?:- )?uses: *(.+)$/gm)].map((match) => match[1].trim());

  it('covers every workflow', () => {
    expect(files).toEqual(expect.arrayContaining(['ci.yml', 'release.yml', 'deploy-relay.yml', 'release-please.yml', 'verify-release-tag.yml']));
    expect(files.flatMap(usesOf).filter((use) => !use.startsWith('./')).length).toBeGreaterThanOrEqual(10);
  });

  it.each(files)('%s pins every action to a full commit SHA with its version noted', (file) => {
    for (const use of usesOf(file)) {
      if (use.startsWith('./')) continue; // same-commit reusable workflow
      expect(use, `${file}: ${use}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  });
});

describe('develop-tier local test scope', () => {
  it('is the command the verification bar names', () => {
    const scripts = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts as Record<string, string>;
    expect(scripts['test:changed']).toBe('node scripts/test-changed.mjs');
    const script = readFileSync(path.join(root, 'scripts/test-changed.mjs'), 'utf8');
    expect(script).toContain("'--changed', base");
    expect(script).toContain('tests/smoke.remote-live.test.ts');
  });

  it('follows the import graph for source, test and docs edits', () => {
    expect(fullRunReason(['src/main/session-manager.ts', 'tests/qr.test.ts', 'docs/TESTING.md', 'AGENTS.md'])).toBeUndefined();
    expect(fullRunReason(['src/renderer/src/package.json', 'scripts/tsconfig-notes.md'])).toBeUndefined();
  });

  it.each([
    'package.json', 'package-lock.json', 'tsconfig.test.json', 'relay/tsconfig.json',
    'vitest.config.ts', 'vitest.relay.config.ts', 'vite.config.web.ts', 'electron.vite.config.ts'
  ])('runs the whole offline suite when %s changes, which no test imports', (file) => {
    expect(fullRunReason(['src/shared/qr.ts', file])).toBe(file);
    expect(fullRunReason([file.replace(/\//g, '\\')])).toBe(file);
  });
});

describe('develop release-tier signal', () => {
  const signal = readWorkflow('develop-release-signal.yml');
  const report = jobsOf('develop-release-signal.yml').get('report')!;

  it('reacts to completed CI runs on develop, outside CI itself', () => {
    expect(signal).toMatch(/^on:\n {2}workflow_run:\n {4}workflows: \[CI\]\n {4}types: \[completed\]\n {4}branches: \[develop\]\n/m);
    expect(signal).not.toMatch(/^ {2}(push|pull_request|pull_request_target):/m);
    const releaseJobs = [...jobsOf('ci.yml')].filter(([, body]) => {
      const condition = conditionOf(body);
      return !condition || evaluate(condition, 'a push to develop');
    });
    expect(releaseJobs.map(([name]) => name)).toEqual(['static', 'offline-tests', 'gate', 'e2e-shards', 'e2e', 'packaged-smoke', 'windows-offline']);
  });

  it('reports only develop pushes that finished, never PR or cancelled runs', () => {
    expect(report).toContain("github.event.workflow_run.event == 'push'");
    expect(report).toContain("github.event.workflow_run.head_branch == 'develop'");
    expect(report).toContain("github.event.workflow_run.conclusion != 'cancelled'");
  });

  it('holds issue-write only in its one job, and runs no code from the CI run', () => {
    expect(signal).toMatch(/^permissions: \{\}$/m);
    expect(report).toMatch(/ {4}permissions:\n {6}actions: read\n {6}contents: read\n {6}issues: write\n {4}steps:/);
    expect(readWorkflow('ci.yml')).not.toMatch(/issues: write/);
    expect(report).toContain('persist-credentials: false');
    expect(report).not.toMatch(/ref:|actions\/download-artifact/);
    expect(report).toContain('run: node scripts/develop-release-signal.mjs');
    expect(report).toContain('GH_TOKEN: ${{ github.token }}');
    // Run metadata reaches the script through env only, never interpolated into a shell line.
    expect(report).not.toMatch(/run: .*\$\{\{/);
  });
});
