// Interpret trusted local vstack records for ordinary develop PRs. Never signs evidence,
// changes a verdict or authorizes a merge. See merge.md for the remaining human/CI checks.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function mixedOfflineRun(check) {
  const c = check.counts;
  return /^offline\.(?:changed-tests(?:-2)?|full-[1-5])$/.test(check.id) && check.source === 'run' && check.status === 'FAIL' &&
    check.reason === 'MISSING_OR_INCOMPLETE_TEST_SUMMARY' && check.exitCode === 0 &&
    check.signal === null && !check.log?.error && Number.isSafeInteger(c?.pass) && c.pass > 0 &&
    Number.isSafeInteger(c.skipped) && c.skipped > 0 && c.tests === c.pass + c.skipped &&
    c.fail === 0 && c.cancelled === 0 && c.todo === 0;
}

export function developChecklist(pr, plan, report) {
  const blocked = [];
  const evidence = [];
  const advisory = [];
  const result = { blocked, evidence, advisory };
  // Release sync-back uses <agent>/sync-vX.Y.Z, not a direct master → develop PR.
  if (pr.baseRefName !== 'develop' || !pr.headRefName || pr.headRefName === 'master' ||
    /(?:^|\/)sync-v\d+\.\d+\.\d+/.test(pr.headRefName) || pr.headRefName.startsWith('release-please--') ||
    ![pr.baseRefOid, pr.headRefOid].every(sha => /^[a-f0-9]{40}$/.test(sha))) {
    return { ...result, blocked: ['Not a pinned develop PR'] };
  }
  if (![plan, report].every(record => record.schemaVersion === 2 && record.profile === 'project' &&
    record.policySource?.mode === 'base' && record.policySource.path === '.vstack/policy.json' &&
    record.binding?.base === pr.baseRefOid && record.binding.candidate === pr.headRefOid) ||
    !['policySha256', 'taskSha256', 'patchId'].every(key => plan.binding[key] && plan.binding[key] === report.binding[key]) ||
    plan.errors.length || plan.violations.length || plan.reasons.length || !plan.checks.length ||
    !['PASS', 'FAIL', 'BLOCKED'].includes(report.outcome)) {
    return { ...result, blocked: ['Invalid, stale or mismatched plan/report'] };
  }
  const checks = new Map(report.checks.map(check => [check.id, check]));
  if (checks.size !== report.checks.length || checks.size !== plan.checks.length) blocked.push('Check set mismatch');
  const explained = new Set();
  const optionalLive = new Set(['live.electron', 'live.harness', 'live.pi-integration', 'live.vox-bot']);
  for (const { id, source, requiresAttestation } of plan.checks) {
    const check = checks.get(id);
    if (!check || check.source !== source) { blocked.push(id); continue; }
    checks.delete(id);
    if (check.status === 'PASS') continue;
    if (mixedOfflineRun(check)) {
      evidence.push(`${id}: review ${check.counts.skipped} skips against base`);
      explained.add(`CHECK_FAILED:${id}`);
    } else if (check.status === 'NOT_RUN' && (source === 'attested' || requiresAttestation === true)) {
      // Missing signatures do not remove the underlying obligation. Require local logs,
      // CI results or review evidence, including for all selected no-credit E2E suites.
      if (source === 'attested' && optionalLive.has(id)) advisory.push(id);
      else evidence.push(id);
      explained.add(`CHECK_NOT_RUN:${id}`);
    } else blocked.push(id);
  }
  for (const reason of report.reasons) {
    if (reason.code === 'UNSIGNED_REPORT') advisory.push(reason.code);
    else if (['REVIEW_MISSING', 'APPROVAL_MISSING'].includes(reason.code)) evidence.push(reason.detail ?? reason.code);
    else if (!explained.has(`${reason.code}:${reason.check}`)) blocked.push(reason.detail ?? reason.code);
  }
  if (report.outcome !== 'PASS' && !report.reasons.length) blocked.push('Unexplained verification failure');
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [number, planFile, reportFile] = process.argv.slice(2);
  if (!/^\d+$/.test(number) || !reportFile) throw new Error('Usage: node .vstack/develop.mjs PR PLAN.json REPORT.json');
  const pr = JSON.parse(execFileSync('gh', ['pr', 'view', number, '--json', 'baseRefName,headRefName,baseRefOid,headRefOid'], { encoding: 'utf8' }));
  const read = file => JSON.parse(readFileSync(file, 'utf8'));
  const result = developChecklist(pr, read(planFile), read(reportFile));
  console.log(JSON.stringify({ ...pr, ...result }, null, 2));
  process.exitCode = result.blocked.length ? 1 : result.evidence.length ? 2 : 0;
}
