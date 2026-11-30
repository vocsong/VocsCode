#!/usr/bin/env node
/**
 * node scripts/check-plan.mjs --base <sha|ref> --candidate <sha|ref> [--repo <path>] [--available <id,...>]
 * Plan verification for a committed merge-base diff (Node 22; --repo defaults to cwd).
 * Readiness must execute the base copy: git show <base>:scripts/check-plan.mjs > tmp.mjs
 * then node tmp.mjs --repo <path> --base <base> --candidate <candidate>. `trusted` means
 * policySource is base; bootstrap always has policyChanged: true and trusted: false.
 * `proposed` lists candidate additions only; they never change trusted requirements.
 * Treat offlineSuites as advisory when plannerChanged is true; discovery is withheld
 * in that case. Only use discovery in a trusted checkout: Vitest can load candidate code.
 * Globs match repo-relative POSIX paths (including dotfiles); ifPresent gates a runner
 * on file presence at either pinned commit (never the worktree).
 * --available replaces the platform-only default (windows on win32, otherwise none).
 * Outputs one JSON plan (not proof); exits 0 even if blocked, 2 on input/Git errors.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const policyFile = 'scripts/check-policy.json';
const offlineId = 'offline.changed-tests';
const usage = 'Usage: node scripts/check-plan.mjs --base <sha|ref> --candidate <sha|ref> [--repo <path>] [--available <id,...>]';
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

/** Match policy globs, with ** spanning segments and other glob syntax within a segment. */
export function matchesPolicyGlob(file, glob) {
  if (!file.split('/').some((segment) => segment.startsWith('.'))) return path.posix.matchesGlob(file, glob);
  const parts = file.split('/');
  const pattern = glob.split('/');
  function match(i, j) {
    if (j === pattern.length) return i === parts.length;
    if (pattern[j] === '**') return match(i, j + 1) || (i < parts.length && match(i + 1, j));
    // Hide the leading dot from Node's matcher without changing what the glob sees.
    return i < parts.length && path.posix.matchesGlob(`_${parts[i]}`, `_${pattern[j]}`) && match(i + 1, j + 1);
  }
  return match(0, 0);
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
    const paths = changed.filter((file) => rule.paths.some((glob) => matchesPolicyGlob(file, glob)));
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
  const trusted = Boolean(baseEntry);
  const policyChanged = baseEntry !== candidateEntry;
  const policyWarning = trusted ? undefined : 'BOOTSTRAP: base has no check policy; using the candidate policy, which is not yet trusted';
  // Compare the pinned tips, not the merge base: divergence in either direction affects trust.
  const plannerChanged = git(root, 'diff', '--no-renames', '--name-only', '-z', base, candidate, '--',
    ':(top,literal)scripts/check-plan.mjs', ':(top,glob)scripts/test-changed*.mjs', ':(top,glob)vitest*.config.*') !== '';
  // Include both sides of a rename: deleting or moving a covered file still affects its old area.
  const changed = [...new Set(git(root, 'diff', '--no-renames', '--name-only', '-z', `${base}...${candidate}`, '--').split('\0').filter(Boolean))].sort(compare);
  const prerequisites = new Set(available ?? (process.platform === 'win32' ? ['windows'] : []));
  const filePresent = (file) => Boolean(treeEntry(root, base, file) || treeEntry(root, candidate, file));
  const { checks, uncovered } = selectChecks(policy, changed, prerequisites, filePresent);
  let proposed = [];
  let proposedUnavailable;
  if (trusted && policyChanged && candidateEntry) {
    const selectedIds = new Set(checks.map(({ id }) => id));
    try {
      const candidatePolicy = parsePolicy(root, candidate, candidateEntry);
      proposed = selectChecks(candidatePolicy, changed, prerequisites, filePresent).checks.filter(({ id }) => !selectedIds.has(id));
    } catch {
      proposedUnavailable = 'Could not evaluate candidate policy; base requirements are unchanged';
    }
  }
  const missingPrerequisites = checks.filter(({ required, status }) => required && status === 'blocked')
    .map(({ id, blockedBy }) => ({ id, blockedBy }));
  const offlineCheck = checks.find(({ id }) => id === offlineId);
  const proposedOfflineCheck = proposed.find(({ id }) => id === offlineId);
  let offline = { offlineSuites: null };
  if (offlineCheck) {
    offline = plannerChanged
      ? { offlineSuites: null, offlineSuitesUnavailable: 'Planner inputs differ between base and candidate' }
      : offlinePlan(root, base, candidate);
    if (offline.offlineSuitesUnavailable) offlineCheck.offlineSuitesUnavailable = offline.offlineSuitesUnavailable;
  } else if (proposedOfflineCheck) {
    proposedOfflineCheck.offlineSuitesUnavailable = 'Discovery is not run for proposed checks';
  }
  return {
    version: 1, base, candidate, policySource: trusted ? 'base' : 'candidate-bootstrap',
    trusted, policyChanged, plannerChanged, ...(policyWarning ? { policyWarning } : {}),
    ...(!changed.length ? { empty: true, note: 'no changed paths; nothing selected is not proof' } : {}),
    missingPrerequisites, changed, checks, proposed, ...(proposedUnavailable ? { proposedUnavailable } : {}), ...offline, uncovered,
  };
}

function parseArgs(args) {
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!['--base', '--candidate', '--available', '--repo'].includes(flag) || options.has(flag) ||
      value === undefined || value.startsWith('--') || (!value && flag !== '--available')) throw new Error(usage);
    options.set(flag, value);
  }
  const base = options.get('--base');
  const candidate = options.get('--candidate');
  if (!base || !candidate) throw new Error(usage);
  const list = options.get('--available');
  const available = list === undefined ? undefined : list ? list.split(',') : [];
  if (available?.some((id) => !/^[\w.-]+$/.test(id))) throw new Error(usage);
  return { base, candidate, available, cwd: options.get('--repo') };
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
