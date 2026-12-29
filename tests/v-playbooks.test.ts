import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { EXCLUDED_VSTACK_SKILLS, SKILL_PACK_VERSION } from '../src/main/skill-pack-bundle';
import { parseFrontmatter } from '../src/main/skills';

const root = path.resolve(__dirname, '..');
const skillsDir = path.join(root, 'node_modules', 'vstack', 'skills');
const overlayDir = path.join(root, '.vstack');

const PLAYBOOKS = ['vbugfix', 'vfeature', 'vredesign', 'vrefactor'];
const FULL_CORE_READERS = [...PLAYBOOKS, 'varchitect'];
const BLOCKS = ['varchitect', 'vcore', 'vformal', 'vgrill', 'vmerge', 'vretro', 'vreview', 'vsetup', 'vslice', 'vspec', 'vverify'];
/** Only the user (or another v* skill, by path) starts these; the rest may auto-trigger. */
const USER_INVOKED = ['varchitect', 'vcore', 'vformal', 'vmerge', 'vretro', 'vsetup', 'vslice', 'vspec'];

const vSkills = readdirSync(skillsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^v[a-z]+$/.test(entry.name) && !EXCLUDED_VSTACK_SKILLS.has(entry.name))
  .map((entry) => entry.name)
  .sort();

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(full);
    return entry.name.endsWith('.md') ? [full] : [];
  });
}

/** Relative targets from Markdown links and from backticked `../name/FILE.md` references. */
function relativeTargets(text: string): string[] {
  const links = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]);
  const ticks = [...text.matchAll(/`(\.\.\/[a-z]+\/[A-Za-z0-9.-]+\.md)`/g)].map((m) => m[1]);
  return [...links, ...ticks]
    .filter((target) => !/^[a-z]+:/i.test(target) && !target.startsWith('#'))
    .map((target) => target.split('#')[0])
    .filter(Boolean);
}

describe('bundled v* playbook skills', () => {
  it('ships exactly the agreed inventory', () => {
    expect(vSkills).toEqual([...PLAYBOOKS, ...BLOCKS].sort());
  });

  it('pins the playbook flows page and its latest history entry to the skill pack', () => {
    const page = 'docs/playbook-flows.html';
    const history = 'docs/PLAYBOOK-FLOWS.md';
    const fix = `Refresh ${page}, set its vocs-skill-pack-version and vocs-flow-updated metas, and add a History row in ${history}.`;
    expect(existsSync(path.join(root, page)), `${page} is missing. ${fix}`).toBe(true);

    const html = readFileSync(path.join(root, page), 'utf8');
    const version = html.match(/<meta name="vocs-skill-pack-version" content="([^"]+)"\s*\/?\s*>/)?.[1];
    const updated = html.match(/<meta name="vocs-flow-updated" content="([^"]+)"\s*\/?\s*>/)?.[1] ?? '';
    expect(version, `Skill pack is v${SKILL_PACK_VERSION} but ${page} has version ${version ?? '(missing)'}. ${fix}`)
      .toBe(String(SKILL_PACK_VERSION));
    const dateFix = `Set a valid YYYY-MM-DD date in ${page}'s vocs-flow-updated meta and the first History row in ${history}.`;
    expect(updated, dateFix).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const date = new Date(`${updated}T00:00:00Z`);
    expect(Number.isFinite(date.getTime()), dateFix).toBe(true);
    expect(date.toISOString().slice(0, 10), dateFix).toBe(updated);

    expect(existsSync(path.join(root, history)), `${history} is missing. ${fix}`).toBe(true);
    const markdown = readFileSync(path.join(root, history), 'utf8');
    const section = markdown.split(/^## History\r?$/m)[1]?.split(/^## /m)[0];
    const firstRow = section?.trim().split(/\r?\n/)[2];
    const row = firstRow?.match(/^\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/);
    expect(row?.slice(1), `Add or update the first History row in ${history} to match v${version} and ${updated} in ${page}.`)
      .toEqual([String(SKILL_PACK_VERSION), updated]);
  });

  it.each(vSkills)('%s has frontmatter every harness can load', (name) => {
    const text = readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8');
    const meta = parseFrontmatter(text);
    expect(meta.name).toBe(name);
    const description = meta.description ?? '';
    expect(description.length).toBeGreaterThan(40);
    // Codex caps skill descriptions at 500 characters; Claude and Pi allow more.
    expect(description.length).toBeLessThanOrEqual(500);
    // A plain YAML scalar breaks on ": " or " #"; keep descriptions parseable by strict loaders (Pi).
    const raw = text.match(/^description: (.*)$/m)?.[1] ?? '';
    expect(raw).toBe(description);
    expect(raw).not.toMatch(/: | #/);
  });

  it.each(vSkills)('%s declares how it may be invoked, the same way on Claude, Pi and Codex', (name) => {
    const text = readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8');
    const userOnly = /^disable-model-invocation: true\r?$/m.test(text);
    expect(userOnly).toBe(USER_INVOKED.includes(name));
    const codex = path.join(skillsDir, name, 'agents', 'openai.yaml');
    if (userOnly) expect(readFileSync(codex, 'utf8')).toMatch(/^policy:\r?\n {2}allow_implicit_invocation: false\r?$/m);
    else expect(existsSync(codex)).toBe(false);
    // A description should open with what triggers it, not with the product name.
    expect(parseFrontmatter(text).description).not.toMatch(/^Vocs Code/);
  });

  it.each(FULL_CORE_READERS)('%s starts from the shared vcore rules', (name) => {
    const text = readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8');
    expect(text).toContain('Read `../vcore/SKILL.md` first');
  });

  it.each(vSkills.filter((name) => name !== 'vcore' && !FULL_CORE_READERS.includes(name)))(
    '%s loads the shared vocabulary when invoked standalone',
    (name) => {
      const text = readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8');
      expect(text).toContain('Read the **Shared vocabulary** section of `../vcore/SKILL.md` before starting');
    },
  );

  it('binds reviewer models to their own authenticated, read-only harnesses', () => {
    const text = readFileSync(path.join(skillsDir, 'vreview', 'SKILL.md'), 'utf8');
    const commands = text.split('```bash')[1]?.split('```')[0] ?? '';
    expect(commands).toContain('claude -p --model claude-opus-5-5 --effort high --permission-mode plan --tools Read,Grep,Glob');
    expect(commands).toContain('pi -p --provider openai-codex --model gpt-6.2-sol --thinking high --no-session --no-extensions --tools read,grep,find,ls');
    expect(text).toContain('Do not pass a Claude model to a Pi subagent');
    expect(text).toContain('`sameFamily: true`');
    expect(text).toContain('Do not advance an incomplete review');
  });

  it('routes single-slice vfeature paths to the lead and multi-slice large runs through builder dispatch', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8');
    const small = text.split(/^## .*Small path/m)[1]?.split(/^## /m)[0];
    const large = text.split(/^## .*Large path/m)[1]?.split(/^## /m)[0];
    expect(small).toMatch(/single slice/i);
    expect(small).toMatch(/no builder/i);
    expect(large).toContain('[Dispatch a builder](#dispatch-builders)');
    expect(large).toMatch(/two or more independent slices/i);
  });

  it('keeps integrated acceptance separate from slice merges', () => {
    const feature = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8');
    const done = feature.split('## Done means')[1]?.replace(/\s+/g, ' ');
    expect(done).toMatch(/integrated acceptance.*recorded \*\*passing\*\* result.*rollout gate/);
    expect(done).toMatch(/small.path.*Feature map.*"acceptance":"pending".*"gated".*reason/);
    expect(feature).toContain('"acceptance":"passed|failed|pending|gated"');
  });

  it('shows a generic start or end run record with optional vfeature acceptance', () => {
    const text = readFileSync(path.join(skillsDir, 'vcore', 'SKILL.md'), 'utf8').split('## Run record')[1]?.split('## Report')[0];
    const sample = text?.split('```json')[1]?.split('```')[0];
    expect(sample).toContain('"playbook":"<name>"');
    expect(sample).toContain('"outcome":"started|merged|held|done|escalated|abandoned"');
    expect(sample).not.toContain('"acceptance"');
    expect(text).toContain('Other playbooks and start lines omit `acceptance`');
    expect(text).toContain('"acceptance":"passed|failed|pending|gated"');
  });

  it('requires the remote head to match verification and review before merging', () => {
    const text = readFileSync(path.join(skillsDir, 'vmerge', 'SKILL.md'), 'utf8');
    const preconditions = text.split('## 1. Preconditions')[1]?.split('## 2.')[0]?.replace(/\s+/g, ' ');
    expect(preconditions).toContain('observed remote head must equal both the verified head and the reviewed head');
    expect(preconditions).toContain('run it and record its result');
    expect(preconditions).toMatch(/only when the overlay makes it the merge path; otherwise re-read the remote head.*--match-head-commit/);
  });

  it('binds each material spec criterion to an observable check and an owner', () => {
    const text = readFileSync(path.join(skillsDir, 'vspec', 'SKILL.md'), 'utf8');
    const shape = text.split('## Shape')[1]?.split('```')[1]?.replace(/\s+/g, ' ');
    expect(shape).toMatch(/material acceptance criterion.*ID.*fixture or starting state.*observable expected outcome.*owner/);
  });

  it('keeps repository-specific verification commands out of bundled skills', () => {
    for (const name of vSkills) {
      for (const file of markdownFiles(path.join(skillsDir, name))) {
        expect(readFileSync(file, 'utf8'), path.relative(root, file))
          .not.toMatch(/scripts\/(?:check-plan|pr-readiness|regression-replay)/);
      }
    }
  });

  it('spells out vfeature builder precedence, the preflight hold and dispatch notice', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    expect(text).toContain('`Builder: <harness> · <model> · <thinking>`');
    expect(text).toContain('the later overlay layer wins');
    expect(text).toContain('hold before creating any worktree or starting any builder');
    expect(text).toContain('On Pi, call `builder_watch` with the state folder and run id after dispatch');
    expect(text).toContain('copy `vfeature/pi/builder-wake.ts` into `~/.pi/agent/extensions/` once');
    expect(text).toContain('On Claude, rely on native background notifications or scheduled wakeups');
    expect(text).toContain("This harness can't wake me. Builders keep running; ask me for status and I'll check.");
  });

  it('marks an unavailable builder as a gate in vfeature dispatch', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8');
    const dispatch = text.split(/^## Dispatch builders\r?$/m)[1]?.split(/^## /m)[0];
    expect(dispatch).toContain('**Gate: builder unavailable.**');
  });

  it('routes routine vfeature fixes to the lead and large reworks through resumed builders', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8');
    const dispatch = text.split(/^## Dispatch builders\r?$/m)[1]?.split(/^## /m)[0];
    const rule = dispatch?.match(/^\d+\. \*\*Re-dispatch\.\*\*[^\r\n]*(?:\r?\n {3}[^\r\n]*)*/m)?.[0].replace(/\s+/g, ' ') ?? '';
    expect(rule).toContain('NOT VERIFIED');
    expect(rule).toContain('rebases, conflict resolution, and routine review or verify fixes');
    expect(rule).toContain('builders.mjs resume-id');
    expect(rule).toContain('the original brief path');
    expect(rule).toContain('the exact findings and failing commands');
    expect(rule).toContain('Resume a harness subagent instead if it supports resuming');
    expect(text).toContain('unreported');
  });

  it('tells the lead how to answer status requests and stop a prior attempt', () => {
    const text = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    expect(text).toContain("When the owner asks for status, run `status` and show every builder's state, elapsed time against estimate, branch and log");
    expect(text.split('**Re-dispatch.**')[1]?.split('**Cleanup.**')[0]).toContain('builders.mjs stop --id <id>');
  });

  it('wires the bundled builder lifecycle into dispatch, monitoring, and cleanup', () => {
    const feature = readFileSync(path.join(skillsDir, 'vfeature', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    const merge = readFileSync(path.join(skillsDir, 'vmerge', 'SKILL.md'), 'utf8').split('## 6. After merge')[1];
    expect(existsSync(path.join(skillsDir, 'vcore', 'scripts', 'builders.mjs'))).toBe(true);
    for (const action of ['start', 'status', 'watch', 'cleanup', 'sweep']) {
      expect(feature).toContain(`node <skills>/vcore/scripts/builders.mjs ${action}`);
    }
    expect(feature).toContain('At the start of every turn');
    expect(feature).toContain('watch --state <state> --run <run>` in the background');
    expect(feature).toContain('whatever the outcome');
    expect(feature).toContain('VOCS_BUILDER_STATUS');
    expect(merge).toContain('builders.mjs cleanup --state <state> --run <run> --slice <slice>');
  });

  it('points all phases at the same glossary as the repo standards', () => {
    const core = readFileSync(path.join(skillsDir, 'vcore', 'SKILL.md'), 'utf8');
    const vocabulary = core.match(/^## Shared vocabulary\r?\n([\s\S]*?)(?=^## )/m)?.[1];
    const glossary = vocabulary?.match(/`(docs\/GLOSSARY\.md)`/)?.[1];
    expect(glossary).toBeDefined();
    const standards = readFileSync(path.join(overlayDir, 'standards.md'), 'utf8');
    const targets = relativeTargets(standards).map((target) => path.resolve(overlayDir, target));
    expect(targets).toContain(path.join(root, glossary!));
    expect(existsSync(path.join(root, glossary!))).toBe(true);
  });

  it('every relative reference between skills resolves', () => {
    const packageRoot = path.dirname(skillsDir);
    // Upstream vstack's vcore/SKILL.md links to vstack's own ../../docs/history.md reference doc.
    const allowedPackageRefs = new Set(['vcore/SKILL.md -> ../../docs/history.md']);
    const broken: string[] = [];
    for (const name of vSkills) {
      for (const file of markdownFiles(path.join(skillsDir, name))) {
        const relFile = path.relative(skillsDir, file).replace(/\\/g, '/');
        for (const target of relativeTargets(readFileSync(file, 'utf8'))) {
          const resolved = path.resolve(path.dirname(file), target);
          const inSkills = resolved.startsWith(skillsDir + path.sep);
          const allowedInPackage = allowedPackageRefs.has(`${relFile} -> ${target}`) && resolved.startsWith(packageRoot + path.sep);
          if ((!inSkills && !allowedInPackage) || !existsSync(resolved)) {
            broken.push(`${path.relative(root, file)} -> ${target}`);
          }
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it('carries the upstream MIT credits', () => {
    const credits = readFileSync(path.join(skillsDir, 'vcore', 'CREDITS.md'), 'utf8');
    for (const holder of ['Matt Pocock', 'Lauren Tan', 'Garry Tan']) {
      expect(credits).toContain(`Copyright (c) 2026 ${holder}`);
    }
    expect(credits).toContain('The above copyright notice and this permission notice shall be included');
  });
});

describe('Vocs Code repo overlay', () => {
  it('fills the slots the playbooks read', () => {
    for (const file of ['feature-map.md', 'standards.md', 'merge.md']) {
      expect(existsSync(path.join(overlayDir, file)), file).toBe(true);
    }
  });

  it('points at files that exist', () => {
    const broken: string[] = [];
    for (const file of markdownFiles(overlayDir)) {
      for (const target of relativeTargets(readFileSync(file, 'utf8'))) {
        if (!existsSync(path.resolve(path.dirname(file), target))) broken.push(`${path.relative(root, file)} -> ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });

  it('declares a merge policy and the develop base', () => {
    const merge = readFileSync(path.join(overlayDir, 'merge.md'), 'utf8');
    expect(merge).toMatch(/^## Policy: (auto|hold)$/m);
    expect(merge).toContain('**Base branch:** `develop`');
    expect(merge).toContain('node .vstack/develop.mjs');
    expect(merge).toContain('`master`');
    expect(merge).toContain('owner approval');
  });

  it('keeps failures, missing proof and release targets out of the develop exception', async () => {
    const url = pathToFileURL(path.join(overlayDir, 'develop.mjs')).href;
    const { developChecklist } = await import(/* @vite-ignore */ url) as {
      developChecklist(pr: unknown, plan: unknown, report: unknown): { blocked: string[]; evidence: string[]; advisory: string[] };
    };
    const pr = { baseRefName: 'develop', headRefName: 'feature', baseRefOid: 'a'.repeat(40), headRefOid: 'b'.repeat(40) };
    const binding = { base: pr.baseRefOid, candidate: pr.headRefOid, policySha256: 'p', taskSha256: 't', patchId: 'diff' };
    const pins = { schemaVersion: 2, profile: 'project', policySource: { mode: 'base', path: '.vstack/policy.json' }, binding };
    const counts = { tests: 5, pass: 4, skipped: 1, fail: 0, todo: 0, cancelled: 0 };
    const offline = { id: 'offline.changed-tests', source: 'run', status: 'FAIL', reason: 'MISSING_OR_INCOMPLETE_TEST_SUMMARY', exitCode: 0, signal: null, counts };
    const e2e = { id: 'e2e.models', source: 'attested', status: 'NOT_RUN' };
    const live = { ...e2e, id: 'live.harness' };
    const checks = [offline, e2e, live];
    const plan = { ...pins, checks, errors: [], violations: [], reasons: [] };
    const report = { ...pins, checks, outcome: 'FAIL', reasons: [{ code: 'CHECK_FAILED', check: offline.id }] };
    expect(developChecklist(pr, plan, report)).toEqual({ blocked: [], evidence: ['offline.changed-tests: review 1 skips against base', 'e2e.models'], advisory: ['live.harness'] });
    const unsigned = { ...report, reasons: [...report.reasons, { code: 'UNSIGNED_REPORT' }, { code: 'REVIEW_MISSING', detail: 'reviewer' }, { code: 'APPROVAL_MISSING', detail: 'owner' }] };
    expect(developChecklist(pr, plan, unsigned)).toMatchObject({ blocked: [], evidence: expect.arrayContaining(['reviewer', 'owner']) });
    const full = { ...offline, id: 'offline.full-1' };
    const paired = { ...plan, checks: [...checks, full] };
    const both = { ...unsigned, checks: paired.checks, reasons: [...unsigned.reasons, { code: 'CHECK_FAILED', check: full.id }] };
    expect(developChecklist(pr, paired, both)).toMatchObject({ blocked: [], evidence: expect.arrayContaining(['offline.full-1: review 1 skips against base', 'reviewer', 'owner']) });
    for (const change of [{ exitCode: 1 }, { log: { error: 'timeout' } }, { counts: { ...counts, fail: 1 } }]) {
      expect(developChecklist(pr, paired, { ...both, checks: [...checks, { ...full, ...change }] }).blocked).toContain(full.id);
    }
    const missing = { ...offline, status: 'NOT_RUN' };
    const gate = { ...report, checks: [missing, e2e, live], reasons: [{ code: 'CHECK_NOT_RUN', check: offline.id }] };
    expect(developChecklist(pr, plan, gate).blocked).toContain(offline.id);
    for (const id of ['live.approval', 'live.packaged-update', 'live.deployed-relay', 'attested.security']) {
      const selected = [offline, e2e, { ...live, id }];
      expect(developChecklist(pr, { ...plan, checks: selected }, { ...report, checks: selected }).evidence).toContain(id);
    }
    for (const change of [
      { baseRefName: 'master' }, { headRefName: 'master' }, { baseRefName: 'release' },
      { headRefName: 'vocscode/sync-v1.2.3' }, { headRefName: 'release-please--branches--master--components--vocs-code' },
      { headRefOid: 'c'.repeat(40) }, { baseRefOid: 'c'.repeat(40) }
    ]) {
      expect(developChecklist({ ...pr, ...change }, plan, report).blocked.length).toBeGreaterThan(0);
    }
    for (const change of [
      { exitCode: 1 }, { signal: 'SIGTERM' }, { status: 'BLOCKED' }, { reason: 'OTHER' },
      { counts: { ...counts, fail: 1 } }, { counts: { ...counts, pass: 0, skipped: 5 } },
      { counts: { ...counts, cancelled: 1 } }, { counts: { ...counts, tests: 6 } }
    ]) expect(developChecklist(pr, plan, { ...report, checks: [{ ...offline, ...change }, e2e, live] }).blocked).toContain(offline.id);
    for (const change of [
      { checks: [offline, live] }, { checks: [offline, e2e, { ...live, status: 'FAIL' }] },
      { binding: { ...binding, taskSha256: 'stale' } }, { reasons: [{ code: 'CANDIDATE_CHANGED' }] }
    ]) expect(developChecklist(pr, plan, { ...report, ...change }).blocked.length).toBeGreaterThan(0);
  });

  it('targets edited offline tests only alongside full coverage for a literal E2E addition', async () => {
    const url = pathToFileURL(path.join(overlayDir, 'changed.mjs')).href;
    const { inventoryTargets } = await import(/* @vite-ignore */ url) as {
      inventoryTargets(before: string, after: string, paths: string[]): string[];
    };
    const before = '{"scripts":{"test:e2e:ci": "node scripts/e2e-guard.mjs tests/e2e.old.test.ts"}}';
    const suite = 'tests/e2e.new.test.ts';
    const after = before.replace('tests/', `${suite} tests/`);
    const paths = ['package.json', suite, 'tests/new.test.ts', 'src/main/new.ts'];
    expect(inventoryTargets(before, after, paths)).toEqual(['tests/new.test.ts']);
    for (const other of [before, after + ' ', after.replace('old', 'other'), after.replace(suite, `${suite} && echo`), after.replace('{', '{"dependencies":{},')]) {
      expect(inventoryTargets(before, other, paths)).toEqual([]);
    }
    for (const other of [paths.slice(1), paths.slice(0, 2), [...paths, 'package-lock.json'], [...paths, 'vitest.config.ts']]) {
      expect(inventoryTargets(before, after, other)).toEqual([]);
    }
    const policy = JSON.parse(readFileSync(path.join(overlayDir, 'policy.json'), 'utf8'));
    const affected = ['offline.changed-tests', 'offline.changed-tests-2'];
    for (const rule of policy.rules) {
      if (rule.require.includes(affected[0])) expect(rule.require).toEqual(expect.arrayContaining(affected));
    }
    affected.forEach((id, i) => expect(policy.checks).toContainEqual(expect.objectContaining({
      id, source: 'run', report: 'junit', minTests: 1, argv: expect.arrayContaining([`--shard=${i + 1}/2`])
    })));
    const shards = [1, 2, 3, 4, 5].map(i => `offline.full-${i}`);
    expect(policy.rules).toContainEqual(expect.objectContaining({ paths: expect.arrayContaining(['package.json']), require: expect.arrayContaining(shards) }));
    expect(policy.fallback.require).toEqual(expect.arrayContaining(shards));
    shards.forEach((id, i) => expect(policy.checks).toContainEqual(expect.objectContaining({
      id, source: 'run', report: 'junit', minTests: 1, argv: expect.arrayContaining([`--shard=${i + 1}/5`])
    })));
  });

  it('points at the vstack policy and validates it against the vstack engine', async () => {
    const map = readFileSync(path.join(overlayDir, 'feature-map.md'), 'utf8');
    expect(map).toContain('.vstack/policy.json');
    const policyPath = path.join(overlayDir, 'policy.json');
    expect(existsSync(policyPath)).toBe(true);
    const policy = JSON.parse(readFileSync(policyPath, 'utf8')) as { version: number; checks: unknown[] };
    expect(policy.version).toBe(2);
    expect(policy.checks.length).toBeGreaterThan(0);
    const policyModUrl = pathToFileURL(path.join(root, 'node_modules', 'vstack', 'src', 'policy.mjs')).href;
    const { validatePolicy } = await import(/* @vite-ignore */ policyModUrl) as { validatePolicy: (p: unknown) => unknown[] };
    expect(validatePolicy(policy)).toEqual([]);
  });
});
