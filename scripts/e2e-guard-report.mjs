import path from 'node:path';

/**
 * Vitest's JSON reporter is the evidence that every requested suite ran a passing assertion.
 * `expectedSkip` lets an offline check accept the skips a file declares (a case gated to the other
 * platform or to an opt-in variable, see test-platform-gates.mjs); every other skip still fails, and
 * a file must pass at least one case unless everything in it was an expected skip.
 */
export function validateE2eReport(reportText, files, childStatus, cwd = process.cwd(), { expectedSkip } = {}) {
  const problems = [];
  let parsed;
  if (!reportText) {
    problems.push('no JSON report');
  } else {
    try {
      parsed = JSON.parse(reportText);
    } catch (error) {
      problems.push(`invalid JSON report: ${error.message}`);
    }
  }

  const results = Array.isArray(parsed?.testResults) ? parsed.testResults : [];
  const tests = results.flatMap((file) =>
    Array.isArray(file?.assertionResults)
      ? file.assertionResults.map((test) => ({ ...test, file: file.name }))
      : []
  );
  const skipped = tests.filter((test) => ['pending', 'skipped', 'todo'].includes(test.status));
  const failed = tests.filter((test) => test.status === 'failed');
  const passed = tests.filter((test) => test.status === 'passed');
  const expected = new Set(expectedSkip ? skipped.filter((test) => expectedSkip(test)) : []);

  if (childStatus !== 0) problems.push(`vitest exited with status ${childStatus ?? 'unknown'}`);
  if (failed.length) problems.push(`${failed.length} test(s) failed`);
  for (const test of skipped) if (!expected.has(test)) problems.push(`skipped: ${test.file} > ${test.fullName ?? test.title}`);
  for (const test of tests) {
    if (!['passed', 'failed', 'pending', 'skipped', 'todo'].includes(test.status)) {
      problems.push(`unexpected test status: ${test.file} > ${test.fullName ?? test.title} (${test.status})`);
    }
  }
  for (const file of files) {
    const abs = path.resolve(cwd, file);
    const collected = tests.filter((test) => typeof test.file === 'string' && path.resolve(cwd, test.file) === abs);
    if (!collected.length) problems.push(`no tests collected: ${file}`);
    const allExpected = collected.length > 0 && collected.every((test) => expected.has(test));
    if (!allExpected && !collected.some((test) => test.status === 'passed')) problems.push(`no passed tests: ${file}`);
  }

  return { passed: passed.length, failed: failed.length, skipped: skipped.length, expectedSkips: expected.size, problems };
}
