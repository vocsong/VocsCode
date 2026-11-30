#!/usr/bin/env node
/**
 * node scripts/check-plan.mjs --base <sha|ref> --candidate <sha|ref> [--available <id,...>]
 * Plan verification for a committed merge-base diff in the current repo (Node 22).
 * Requirements come from the pinned base policy, except on first adoption. Policy
 * globs match repo-relative POSIX paths; ifPresent gates a not-yet-landed runner
 * on file presence at either pinned commit (never the worktree). For discovery,
 * use a trusted checkout: Vitest can load config code at the candidate.
 * --available replaces the platform-only default (windows on win32, otherwise none).
 * Outputs one JSON plan (not proof); exits 0 even if blocked, 2 on input/Git errors.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const policyFile = 'scripts/check-policy.json';
const offlineId = 'offline.changed-tests';
const usage = 'Usage: node scripts/check-plan.mjs --base <sha|ref> --candidate <sha|ref> [--available <id,...>]';
const gitEnv = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1' };

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args.join(' ')} failed (${result.signal ?? result.status})`);
  return result.stdout;
}

function commit(cwd, ref) {
  return git(cwd, 'rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`).trim();
}

function treeEntry(cwd, sha, file) {
  return git(cwd, 'ls-tree', '-z', sha, '--', `:(literal)${file}`);
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parsePolicy(cwd, sha, entry) {
  if (!/^100[0-7]+ blob /.test(entry)) throw new Error(`${sha}:${policyFile} must be a regular policy file`);
  const policy = JSON.parse(git(cwd, 'show', `${sha}:${policyFile}`));
  if (!Array.isArray(policy?.rules) || !policy.fallback) throw new Error('Expected policy rules and a fallback');
  const ruleIds = new Set();
  for (const rule of [...policy.rules, policy.fallback]) {
    if (!rule?.id || typeof rule.id !== 'string' || ruleIds.has(rule.id) || !Array.isArray(rule.paths) ||
      !rule.paths.every((glob) => typeof glob === 'string' && glob.length > 0) || !Array.isArray(rule.checks)) {
      throw new Error(`Invalid or duplicate policy rule: ${rule?.id}`);
    }
    ruleIds.add(rule.id);
    for (const check of rule.checks) {
      const fields = [check?.command, check?.procedure].filter((value) => value !== undefined);
      if (!check?.id || typeof check.id !== 'string' || !['command', 'suite', 'manual', 'live'].includes(check.kind) ||
        typeof check.required !== 'boolean' || fields.length !== 1 || typeof fields[0] !== 'string' || !fields[0].trim() ||
        (check.needs !== undefined && (!Array.isArray(check.needs) || !check.needs.every((id) => typeof id === 'string' && id))) ||
        (check.ifPresent !== undefined && (typeof check.ifPresent !== 'string' || !check.ifPresent))) {
        throw new Error(`Invalid check in policy rule ${rule.id}: ${check?.id}`);
      }
    }
  }
  if (policy.fallback.paths.length || !policy.fallback.checks.some((check) => check.required && !check.ifPresent)) {
    throw new Error('Policy fallback must have no globs and include an unconditional required check');
  }
  return policy;
}

function selectChecks(policy, changed, available, filePresent) {
  const covered = new Set();
  const selected = new Map();
  function add(rule, paths) {
    if (!paths.length) return;
    for (const { id, kind, required, command, procedure, needs = [], ifPresent } of rule.checks) {
      if (ifPresent && !filePresent(ifPresent)) continue;
      let check = selected.get(id);
      if (!check) {
        check = { id, kind, required: false, command, procedure, reasons: [], needs: new Set() };
        selected.set(id, check);
      } else if (check.kind !== kind || check.command !== command || check.procedure !== procedure) {
        throw new Error(`Conflicting definitions for policy check ${id}`);
      }
      check.required ||= required;
      check.reasons.push({ rule: rule.id, paths });
      for (const need of needs) check.needs.add(need);
    }
  }
  for (const rule of policy.rules) {
    const paths = changed.filter((file) => rule.paths.some((glob) => path.posix.matchesGlob(file, glob)));
    for (const file of paths) covered.add(file);
    add(rule, paths);
  }
  const uncovered = changed.filter((file) => !covered.has(file));
  add(policy.fallback, uncovered);
  const checks = [...selected.values()].sort((a, b) => compare(a.id, b.id)).map(({ needs, ...check }) => {
    check.reasons.sort((a, b) => compare(a.rule, b.rule));
    const blockedBy = [...needs].filter((need) => !available.has(need)).sort(compare);
    return blockedBy.length ? { ...check, status: 'blocked', blockedBy } : { ...check, status: 'selected' };
  });
  return { checks, uncovered };
}

function checkoutProblem(root, candidate) {
  if (commit(root, 'HEAD') !== candidate) return 'Checkout HEAD is not the pinned candidate';
  if (git(root, 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none')) return 'Checkout is dirty';
  return undefined;
}

function offlinePlan(root, base, candidate) {
  const unavailable = (reason) => ({ offlineSuites: null, offlineSuitesUnavailable: reason });
  const problem = checkoutProblem(root, candidate);
  if (problem) return unavailable(problem);
  if (!treeEntry(root, candidate, 'scripts/test-changed.mjs')) return unavailable('Candidate has no scripts/test-changed.mjs');
  const run = spawnSync(process.execPath, ['scripts/test-changed.mjs', '--plan'], {
    cwd: root, encoding: 'utf8', env: { ...gitEnv, VOCS_CODE_TEST_BASE: base },
  });
  const after = checkoutProblem(root, candidate);
  if (after) return unavailable(after);
  try {
    if (run.error) throw run.error;
    if (run.status !== 0 && run.status !== 1) throw new Error(`exit ${run.signal ?? run.status}`);
    const plan = JSON.parse(run.stdout);
    if (plan?.criterion !== offlineId || plan.base !== base || !['affected', 'full-toolchain'].includes(plan.mode) ||
      typeof plan.reason !== 'string' || plan.platform !== process.platform || plan.nodeVersion !== process.version ||
      typeof plan.vitestVersion !== 'string' || !Array.isArray(plan.suites) || !plan.suites.every((file) => typeof file === 'string') ||
      run.status !== (plan.suites.length ? 0 : 1)) {
      throw new Error('invalid PR 776 plan');
    }
    return { offlineSuites: plan.suites.length ? plan : { ...plan, note: 'empty selection is not behavioral proof' } };
  } catch {
    return unavailable('Changed-test discovery failed; run node scripts/test-changed.mjs --plan in the pinned checkout for diagnostics');
  }
}

/** Plan a committed diff in the given Git checkout. No selected check is executed. */
export function createCheckPlan({ cwd = process.cwd(), base: baseRef, candidate: candidateRef, available }) {
  const root = git(cwd, 'rev-parse', '--show-toplevel').trimEnd();
  const base = commit(root, baseRef);
  const candidate = commit(root, candidateRef);
  const baseEntry = treeEntry(root, base, policyFile);
  const candidateEntry = treeEntry(root, candidate, policyFile);
  if (!baseEntry && !candidateEntry) throw new Error(`Neither pinned commit has ${policyFile}`);
  const policy = parsePolicy(root, baseEntry ? base : candidate, baseEntry || candidateEntry);
  const policyWarning = baseEntry ? undefined : 'BOOTSTRAP: base has no check policy; using the candidate policy, which is not yet trusted';
  // Include both sides of a rename: deleting or moving a covered file still affects its old area.
  const changed = [...new Set(git(root, 'diff', '--no-renames', '--name-only', '-z', `${base}...${candidate}`, '--').split('\0').filter(Boolean))].sort(compare);
  const { checks, uncovered } = selectChecks(policy, changed,
    new Set(available ?? (process.platform === 'win32' ? ['windows'] : [])),
    (file) => Boolean(treeEntry(root, base, file) || treeEntry(root, candidate, file)));
  const missingPrerequisites = checks.filter(({ required, status }) => required && status === 'blocked')
    .map(({ id, blockedBy }) => ({ id, blockedBy }));
  const offline = checks.some(({ id }) => id === offlineId)
    ? offlinePlan(root, base, candidate) : { offlineSuites: null };
  return {
    version: 1, base, candidate, policySource: baseEntry ? 'base' : 'candidate-bootstrap',
    policyChanged: baseEntry !== candidateEntry, ...(policyWarning ? { policyWarning } : {}),
    missingPrerequisites, changed, checks, ...offline, uncovered,
  };
}

function parseArgs(args) {
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!['--base', '--candidate', '--available'].includes(flag) || options.has(flag) ||
      value === undefined || value.startsWith('--') || (!value && flag !== '--available')) throw new Error(usage);
    options.set(flag, value);
  }
  const base = options.get('--base');
  const candidate = options.get('--candidate');
  if (!base || !candidate) throw new Error(usage);
  const list = options.get('--available');
  const available = list === undefined ? undefined : list ? list.split(',') : [];
  if (available?.some((id) => !/^[\w.-]+$/.test(id))) throw new Error(usage);
  return { base, candidate, available };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const plan = createCheckPlan(parseArgs(process.argv.slice(2)));
    if (plan.policyWarning) console.error(plan.policyWarning);
    console.log(JSON.stringify(plan));
  } catch (error) {
    console.error(`Cannot produce check plan: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}
