import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { planSignal } from '../scripts/develop-release-signal.mjs';
import { fullRunReason } from '../scripts/test-changed-scope.mjs';

const root = path.resolve(import.meta.dirname, '..');
const workflow = readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const prFiles = JSON.parse(readFileSync(path.join(root, 'scripts/pr-test-files.json'), 'utf8')) as string[];
/** A job as it was before its groups reported for the closing check. Those steps are held to their own rules below. */
function job(name: string) {
  return wholeJob(name).split(/^(?= {6}- )/m).filter((step) => !/^ {6}- name: (?:Report|Upload) test group\n/.test(step)).join('');
}
function wholeJob(name: string) {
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

/** Evaluate a one-line Actions condition over `github.event_name/ref/base_ref`, a job's own
 *  `document_only` answer (`''` when its scope step gave none), `always()` and `cancelled()` (a run that goes on). */
function evaluate(condition: string, run: Run, documentOnly: boolean | '' = false): boolean {
  const expr = condition.trim().replace(/^\$\{\{\s*([^]*?)\s*\}\}$/, '$1').replace(/^"([^]*)"$/, '$1');
  const ctx = runs[run];
  const js = expr
    .replace(/github\.(event_name|base_ref|ref)\b/g, (_, field: keyof typeof ctx) => JSON.stringify(ctx[field]))
    .replace(/steps\.documents\.outputs\.document_only\b/g, JSON.stringify(String(documentOnly)))
    .replace(/always\(\)/g, 'true')
    .replace(/\bcancelled\(\)/g, 'false')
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
    // Its own scope step decides, so it starts at once.
    expect(needsOf(builders)).toEqual([]);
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

  it('runs the Windows bots E2E test through the guard for develop PRs in scope, and never passes on an unknown scope', () => {
    const bots = job('windows-bots-shards');
    // No job condition: the release tag gate rejects a skipped job other than the Builder one.
    expect(conditionOf(bots)).toBeUndefined();
    expect(needsOf(bots)).toEqual([]);
    expect(bots).not.toContain('continue-on-error');
    const runsOn = /^ {4}runs-on: \$\{\{ (.+) && 'windows-latest' \|\| 'ubuntu-latest' \}\}$/m.exec(bots)?.[1];
    for (const run of Object.keys(runs) as Run[]) {
      const developPr = run === 'a PR into develop';
      expect(evaluate(runsOn!, run), run).toBe(developPr);
      expect(evaluate(conditionOf(bots, 'Check bots E2E scope')!, run), run).toBe(developPr);
      expect(evaluate(conditionOf(bots, 'Covered by the E2E shards')!, run), run).toBe(!developPr);
    }
    // Those other runs do run the suite, in the E2E shards.
    const scripts = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts as Record<string, string>;
    expect(scripts['test:e2e:ci'].split(' ')).toContain('tests/e2e.bots.test.ts');

    expect(bots).toContain('fetch-depth: 0');
    const scope = stepOf(bots, 'Check bots E2E scope');
    expect(scope).toContain('id: scope');
    expect(scope).toContain('PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}');
    expect(scope).toContain('run: node scripts/bots-e2e-scope.mjs origin/develop "$PR_HEAD_SHA" >> "$GITHUB_OUTPUT"');
    expect(conditionOf(bots, 'Bots E2E not applicable')).toBe("steps.scope.outputs.run == 'false'");
    // Setup, install, build and test: everything but a clear "false" runs them all.
    const steps = bots.split(/^ {6}- /m).slice(1);
    const run = steps.slice(steps.findIndex((step) => step.startsWith('name: Bots E2E not applicable')) + 1, -1);
    expect(run.map((step) => /^ {8}if: (.+)$/m.exec(step)?.[1])).toEqual(Array(4).fill("steps.scope.outcome == 'success' && steps.scope.outputs.run != 'false'"));
    expect(run.join('')).toMatch(/npm ci --include=dev[^]*npm run build[^]*node scripts\/e2e-guard\.mjs tests\/e2e\.bots\.test\.ts\n/);
    expect(stepOf(bots, 'Run the bots E2E test')).toMatch(/^ {8}id: bots\n[^]* {10}VOCS_CODE_TEST_PART: \$\{\{ matrix\.shard \}\}\/2\n/m);
    expect(prFiles).toEqual(expect.arrayContaining(['tests/bots-e2e-scope.test.ts', 'tests/e2e-guard-parts.test.ts']));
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
      'tests/relay-core.test.ts', 'tests/web-dashboard.test.tsx', 'tests/workspace-files.test.ts'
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

describe('document-only develop PRs', () => {
  const developPr = "github.event_name == 'pull_request' && github.base_ref == 'develop'";
  const documentOnly = "steps.documents.outputs.document_only == 'true'";

  it('decides the scope from the PR head against develop, and defaults to the full tier', () => {
    const scope = job('scope');
    // No job condition: the release tag gate accepts no skipped job but the Builder one.
    expect(conditionOf(scope)).toBeUndefined();
    expect(needsOf(scope)).toEqual([]);
    expect(scope).not.toContain('continue-on-error');
    expect(scope).toContain("document_only: ${{ steps.documents.outputs.document_only || 'false' }}");
    expect(scope).toContain('fetch-depth: 0');
    const decide = stepOf(scope, 'Check document scope');
    expect(decide).toContain('id: documents');
    expect(decide).toContain('PR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}');
    expect(decide).toContain('run: node scripts/document-only-scope.mjs origin/develop "$PR_HEAD_SHA" >> "$GITHUB_OUTPUT"');
    expect(conditionOf(scope, 'Check document scope')).toBe(developPr);
  });

  it('runs only the PR text and link checks for them, and nothing in the scope job on other runs', () => {
    const steps = job('scope').split(/^ {6}- /m).slice(1);
    const conditions = steps.map((step) => /^ {8}if: (.+)$/m.exec(step)?.[1]);
    expect(conditions).toEqual([developPr, developPr, developPr, documentOnly, documentOnly]);
    expect(stepOf(job('scope'), 'Document PR text')).toMatch(/^ {8}run: node scripts\/check-pr-text\.mjs --github-event$/m);
    expect(stepOf(job('scope'), 'Documentation links')).toMatch(/^ {8}run: node scripts\/check-doc-links\.mjs$/m);
  });

  it('makes only the gathering jobs, the packaged smoke and the closing check wait for another job', () => {
    const waiting = [...jobsOf('ci.yml')].filter(([, body]) => needsOf(body).length > 0).map(([name]) => name);
    expect(waiting).toEqual(['gate', 'e2e', 'packaged-smoke', 'windows-bots', 'test-matrix']);
  });

  it.each(['static', 'offline-tests'])('%s starts at once, reads the scope itself and stops there only for documents', (name) => {
    const body = job(name);
    expect(needsOf(body)).toEqual([]);
    expect(conditionOf(body)).toBeUndefined();
    expect(body).not.toContain('continue-on-error');
    // The same step as the scope job, so the answers match.
    expect(stepOf(body, 'Check document scope').replace(/\n {6}#[^]*$/, '\n')).toBe(stepOf(job('scope'), 'Check document scope'));
    const steps = body.split(/^ {6}- /m).slice(1);
    expect(steps[0]).toMatch(/^uses: actions\/checkout@/);
    expect(steps[1]).toMatch(/^name: Check document scope\n/);
    const starts = (step: string, run: Run, documentOnly: boolean | '') => evaluate(/^ {8}if: (.+)$/m.exec(step)?.[1] ?? 'true', run, documentOnly);
    for (const step of steps.slice(2)) {
      expect(starts(step, 'a PR into develop', true), step).toBe(false);
      // No answer runs everything, as "false" does; the other runs never ask.
      expect(starts(step, 'a PR into develop', ''), step).toBe(starts(step, 'a PR into develop', false));
    }
    for (const run of Object.keys(runs) as Run[]) {
      const tests = steps.filter((step) => /run: npm run (?:typecheck|lint|build|test:relay-do|test:pr)\n|npm test --/.test(step) && starts(step, run, ''));
      expect(tests, run).toHaveLength(name === 'static' ? 4 : 1);
    }
  });

  it('feeds the gate the real result of every job it stands for', () => {
    const gate = job('gate');
    expect(needsOf(gate)).toEqual(['scope', 'static', 'offline-tests']);
    // A skipped required check counts as passing, so the gate must run after a failed need.
    expect(conditionOf(gate)).toBe('always()');
    expect(gate).not.toContain('continue-on-error');
    expect(gate).toContain('SCOPE: ${{ needs.scope.result }}');
    expect(gate).toContain('DOCUMENT_ONLY: ${{ needs.scope.outputs.document_only }}');
    expect(gate).toContain('STATIC: ${{ needs.static.result }}');
    expect(gate).toContain('OFFLINE: ${{ needs.offline-tests.result }}');
    expect(gate).toContain(`PARTS: \${{ needs.static.outputs.document_only }} ${[1, 2, 3].map((shard) => `\${{ needs.offline-tests.outputs.document_only_${shard} }}`).join(' ')}\n`);
    const answer = "steps.documents.outputs.document_only || 'false'";
    expect(job('static')).toContain(`      document_only: \${{ ${answer} }}\n`);
    // One per shard: with a shared output the last shard would hide the others.
    for (const shard of [1, 2, 3]) expect(job('offline-tests')).toContain(`      document_only_${shard}: \${{ matrix.shard == ${shard} && (${answer}) || '' }}\n`);
  });

  // Run the gate's own shell script. On Windows use Git's bash, never the WSL launcher on PATH.
  const bash = process.platform === 'win32'
    ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe') : 'bash';
  const gateScript = stepOf(job('gate'), 'Require every part to pass').split('run: |\n')[1].replace(/^ {10}/gm, '');

  const ran = 'false false false false';
  const stopped = 'true true true true';
  it.each([
    ['success', 'false', 'success', 'success', ran, true],
    ['success', 'true', 'success', 'success', stopped, true],
    // A part that ran everything on a document-only change did more than it had to.
    ['success', 'true', 'success', 'success', ran, true],
    // Scope failed, was cancelled or gave no answer: never green, whatever the parts did.
    ['failure', 'true', 'success', 'success', stopped, false],
    ['failure', 'false', 'success', 'success', ran, false],
    ['failure', '', 'success', 'success', ran, false],
    ['cancelled', '', 'success', 'success', ran, false],
    ['skipped', '', 'success', 'success', ran, false],
    ['success', '', 'success', 'success', ran, false],
    ['success', '', 'success', 'success', stopped, false],
    // A part that stopped early, or did not say, when the change is not document-only.
    ['success', 'false', 'success', 'success', 'true false false false', false],
    ['success', 'false', 'success', 'success', 'false false true false', false],
    ['success', 'false', 'success', 'success', 'false false  false', false],
    ['success', 'false', 'success', 'success', '   ', false],
    // Every part has to succeed, on either kind of change.
    ['success', 'false', 'skipped', 'skipped', '   ', false],
    ['success', 'false', 'success', 'skipped', 'false   ', false],
    ['success', 'false', 'failure', 'success', ran, false],
    ['success', 'false', 'success', 'cancelled', ran, false],
    ['success', 'true', 'skipped', 'skipped', '   ', false],
    ['success', 'true', 'failure', 'success', stopped, false],
    ['success', 'true', 'success', 'cancelled', stopped, false],
    ['', '', '', '', '', false]
  ])('gate with scope=%j document_only=%j static=%j offline=%j parts=%j passes: %s', (SCOPE, DOCUMENT_ONLY, STATIC, OFFLINE, PARTS, passes) => {
    const result = spawnSync(bash, ['-e', '-c', gateScript], { encoding: 'utf8', env: { ...process.env, SCOPE, DOCUMENT_ONLY, STATIC, OFFLINE, PARTS } });
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain(`Scope: ${SCOPE}, document-only: ${DOCUMENT_ONLY}`);
    expect(result.status).toBe(passes ? 0 : 1);
  });
});

describe('the required bots E2E check', () => {
  const gather = job('windows-bots');
  const shards = job('windows-bots-shards');

  it('always reports, and hears each half separately: covered, not applicable, or the half the guard ran', () => {
    expect(needsOf(gather)).toEqual(['windows-bots-shards']);
    expect(conditionOf(gather)).toBe('always()');
    expect(gather).not.toMatch(/continue-on-error|^ {8}if:/m);
    for (const half of [1, 2]) {
      expect(shards).toContain(`      answer_${half}: \${{ matrix.shard == ${half} && (steps.covered.outputs.answer || steps.idle.outputs.answer || steps.bots.outputs.part) || '' }}\n`);
      expect(gather).toContain(`          HALF_${half}: \${{ needs.windows-bots-shards.outputs.answer_${half} }}\n`);
    }
    expect(gather).toContain('          RESULT: ${{ needs.windows-bots-shards.result }}\n');
    expect(stepOf(shards, 'Covered by the E2E shards')).toMatch(/^ {8}id: covered\n[^]*echo "answer=covered by the e2e shards" >> "\$GITHUB_OUTPUT"/m);
    expect(stepOf(shards, 'Bots E2E not applicable')).toMatch(/^ {8}id: idle\n[^]*echo "answer=not applicable" >> "\$GITHUB_OUTPUT"/m);
  });

  const bash = process.platform === 'win32'
    ? path.resolve(execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(), '../../../bin/bash.exe') : 'bash';
  const script = stepOf(gather, 'Require both halves to pass').split('run: |\n')[1].replace(/^ {10}/gm, '');
  const [one, two] = ['1/2 32 tests 0123456789abcdef', '2/2 32 tests 0123456789abcdef'];
  it.each([
    ['success', one, two, true],
    ['success', 'not applicable', 'not applicable', true],
    ['success', 'covered by the e2e shards', 'covered by the e2e shards', true],
    // A half that failed, was cancelled or was skipped, whatever it said before.
    ['failure', one, two, false],
    ['failure', one, '', false],
    ['cancelled', one, two, false],
    ['skipped', '', '', false],
    ['', '', '', false],
    // A half that is missing or gave no answer, although nothing failed.
    ['success', one, '', false],
    ['success', '', two, false],
    ['success', '', '', false],
    // One half stopped early, both ran the same half, or they split the suite differently.
    ['success', one, 'not applicable', false],
    ['success', 'not applicable', two, false],
    ['success', one, one, false],
    ['success', two, two, false],
    ['success', two, one, false],
    ['success', one, '2/2 31 tests fedcba9876543210', false]
  ])('with result=%j first=%j second=%j passes: %s', (RESULT, HALF_1, HALF_2, passes) => {
    const result = spawnSync(bash, ['-e', '-c', script], { encoding: 'utf8', env: { ...process.env, RESULT, HALF_1, HALF_2 } });
    expect(result.error).toBeUndefined();
    expect(result.stdout).toContain(`Result: ${RESULT}, first half: ${HALF_1}`);
    expect(result.status).toBe(passes ? 0 : 1);
  });
});

describe('sharded suites keep the required checks', () => {
  /** The status checks the branch rulesets require, by CI display name. */
  const required = ['typecheck · test · build (ubuntu)', 'Windows Builder lifecycle (offline)', 'Windows bots E2E (offline)', 'e2e, no provider credit (windows)', 'Windows ownership and recovery (offline)', 'Windows packaged-app smoke (offline)'];

  it.each(required)('reports "%s" from exactly one job with no matrix, so the name never gains a suffix', (check) => {
    const owners = [...jobsOf('ci.yml')].filter(([, body]) => new RegExp(`^ {4}name: ${check.replace(/[().]/g, '\\$&')}$`, 'm').test(body));
    expect(owners.map(([name]) => name)).toHaveLength(1);
    expect(owners[0][1]).not.toContain('matrix');
  });

  it.each([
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
    ['e2e-shards', 4],
    ['windows-bots-shards', 2]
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

describe('the closing check, report only', () => {
  const closing = jobsOf('ci.yml').get('test-matrix')!;
  const steps = closing.split(/^ {6}- /m).slice(1);
  const groups = ['offline-tests', 'e2e-shards', 'packaged-smoke', 'windows-offline', 'windows-builders', 'windows-bots-shards'];

  it('can’t fail or hold up a run: nothing needs it, each step may fail, and it is skipped only in a cancelled run', () => {
    for (const [name, body] of jobsOf('ci.yml')) expect(needsOf(body), name).not.toContain('test-matrix');
    expect(steps).toHaveLength(4);
    for (const step of steps) {
      expect(step).toMatch(/^ {8}continue-on-error: true$/m);
      expect(step).toMatch(/^ {8}timeout-minutes: [1-5]$/m);
    }
    // A job that fails is still red in the list of jobs under continue-on-error, so it must be on the steps.
    expect(closing).not.toMatch(/^ {4}continue-on-error/m);
    expect(conditionOf(closing)).toBe('${{ !cancelled() }}');
    expect(closing).not.toMatch(/^ {8}if:/m);
  });

  it('passes the two readers of a run’s jobs: the release tag gate and the develop signal', () => {
    // The gate's own rule: every job but a skipped Builder one has to say success.
    const name = /^ {4}name: (.+)$/m.exec(closing)![1];
    const rule = /select\(\.name != "([^"]+)" or \.conclusion != "skipped"\)/.exec(readWorkflow('verify-release-tag.yml'))![1];
    for (const run of ['a push to master', 'a manual dispatch', 'a push to develop'] as Run[]) {
      const jobs = [...jobsOf('ci.yml')].map(([, body]) => ({ name: /^ {4}name: (.+)$/m.exec(body)![1], conclusion: !conditionOf(body) || evaluate(conditionOf(body)!, run) ? 'success' : 'skipped' }));
      expect(jobs).toContainEqual({ name, conclusion: 'success' });
      expect(jobs.filter((entry) => entry.conclusion !== 'success' && !(entry.name === rule && entry.conclusion === 'skipped')), run).toEqual([]);
      const signal = { sha: 'a', runUrl: 'u', openIssue: 7 };
      expect(planSignal({ ...signal, conclusion: 'success', jobs }).action).toBe('close');
      const red = jobs.map((entry) => (entry.name === 'Windows ownership and recovery (offline)' ? { ...entry, conclusion: 'failure' } : entry));
      expect(planSignal({ ...signal, conclusion: 'failure', jobs: red }).failing).toEqual(['Windows ownership and recovery (offline) (failure)']);
    }
  });

  it('reads with the least rights, no secret, and the target branch’s script and list', () => {
    expect(closing).toMatch(/^ {4}permissions:\n {6}actions: read\n {6}contents: read\n {4}steps:/m);
    expect(closing).not.toMatch(/secrets\.|: write/);
    expect(closing).toContain('persist-credentials: false');
    const script = closing.split('run: |\n')[1];
    // What a PR can name or write reaches the shell through env only.
    expect(script.split('      - uses')[0]).not.toContain('${{');
    expect(script).toContain('base=$(git rev-parse HEAD^1); source=target');
    expect(script).toContain('node "$trusted/scripts/matrix-check.mjs"');
    expect(script).toMatch(/if \[ ! -f "\$trusted\/scripts\/matrix-check\.mjs" \]; then trusted="\$GITHUB_WORKSPACE"; source=change; fi/);
    expect(closing).not.toContain('npm ');
  });

  it('waits for every job that runs a group, and no group’s report can fail its job', () => {
    expect(needsOf(closing).sort()).toEqual(['static', ...groups].sort());
    for (const [name, body] of jobsOf('ci.yml')) {
      const own = body.split(/^ {6}- /m).filter((step) => /^name: (?:Report|Upload) test group\n/.test(step));
      expect(own, name).toHaveLength(groups.includes(name) ? 2 : 0);
      for (const step of own) {
        expect(step).toMatch(/^ {8}if: always\(\)/m);
        expect(step).toMatch(/^ {8}continue-on-error: true$/m);
        expect(step).toMatch(/^ {8}timeout-minutes: 3$/m);
      }
      // Last, so that nothing of the job comes after them.
      if (own.length) expect(body.split(/^ {6}- /m).slice(-2).join('')).toContain(own.join('').trimEnd().slice(0, 200));
    }
  });
});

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
    expect(fullRunReason(['src/main/session-manager.ts', 'tests/pairing-link.test.ts', 'docs/TESTING.md', 'AGENTS.md'])).toBeUndefined();
    expect(fullRunReason(['src/renderer/src/package.json', 'scripts/tsconfig-notes.md'])).toBeUndefined();
  });

  it.each([
    'package.json', 'package-lock.json', 'tsconfig.test.json', 'relay/tsconfig.json',
    'vitest.config.ts', 'vitest.relay.config.ts', 'vite.config.web.ts', 'electron.vite.config.ts'
  ])('runs the whole offline suite when %s changes, which no test imports', (file) => {
    expect(fullRunReason(['src/shared/pairing.ts', file])).toBe(file);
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
    expect(releaseJobs.map(([name]) => name)).toEqual(['scope', 'static', 'offline-tests', 'gate', 'e2e-shards', 'e2e', 'packaged-smoke', 'windows-offline', 'windows-bots-shards', 'windows-bots', 'test-matrix']);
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
