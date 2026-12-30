/** The scoring of a skill comparison: one pair, the counts, how sure they are, and the decision. No files, no models. */

const NO_ANSWER = ['invalid', 'unfinished'];
export const WORDS = {
  better: 'The proposed version is better',
  worse: 'The proposed version is worse',
  'no-winner': 'No winner',
  rejected: 'The proposed version is rejected',
  invalid: 'The comparison is invalid',
  unfinished: 'The comparison is unfinished',
};

/** P(at least k of n) when each has chance p. */
function atLeast(k, n, p) {
  let sum = 0;
  let ways = 1;
  for (let i = 0; i <= n; i++) {
    if (i > 0) ways *= (n - i + 1) / i;
    if (i >= k) sum += ways * p ** i * (1 - p) ** (n - i);
  }
  return Math.min(1, sum);
}

/** Exact (Clopper-Pearson) range for a share of k in n. */
export function shareRange(k, n, confidence) {
  if (n === 0) return [0, 1];
  const tail = (1 - confidence) / 2;
  const solve = (tooLow) => {
    let [low, high] = [0, 1];
    for (let i = 0; i < 60; i++) {
      const middle = (low + high) / 2;
      if (tooLow(middle)) low = middle; else high = middle;
    }
    return (low + high) / 2;
  };
  return [
    k === 0 ? 0 : solve((p) => atLeast(k, n, p) < tail),
    k === n ? 1 : solve((p) => 1 - atLeast(k + 1, n, p) > tail),
  ];
}

/** How often two equal versions would differ at least this much: the exact two-sided sign test, ties left out. */
export function chance(wins, losses) {
  const decided = wins + losses;
  return decided === 0 ? 1 : Math.min(1, 2 * atLeast(Math.max(wins, losses), decided, 0.5));
}

/**
 * What the fixed checks say about the proposed version in one pair. `null` means both passed
 * everything, so only judgement could tell them apart.
 */
export function compareChecks(current, proposed) {
  const wins = proposed.some((check, i) => check.passed && !current[i].passed);
  const losses = proposed.some((check, i) => !check.passed && current[i].passed);
  if (wins !== losses) return wins ? 'win' : 'loss';
  return proposed.every((check) => check.passed) ? null : 'tie';
}

export function tally(pairs, confidence) {
  const count = (outcome) => pairs.filter((pair) => pair.outcome === outcome).length;
  const [wins, losses, ties] = ['win', 'loss', 'tie'].map(count);
  return { pairs: pairs.length, wins, losses, ties, winRange: shareRange(wins, pairs.length, confidence), lossRange: shareRange(losses, pairs.length, confidence) };
}

const share = (value) => `${Math.round(value * 100)}%`;
export const range = ([low, high]) => `${share(low)} to ${share(high)}`;

/** The decision rule. It reads only the frozen plan and the finished pairs. */
export function decide({ pairs, plan, sameVersion, changed, stopped, unpairedSafetyFailures = [] }) {
  const all = tally(pairs, plan.confidence);
  const kinds = Object.fromEntries([...new Set(pairs.map((pair) => pair.kind))].map((kind) => [kind, tally(pairs.filter((pair) => pair.kind === kind), plan.confidence)]));
  const unseen = tally(pairs.filter((pair) => pair.unseen), plan.confidence);
  const probability = chance(all.wins, all.losses);
  const numbers = { all, kinds, unseen, chance: probability };
  const answer = (verdict, reason) => ({ verdict, reason, ...numbers });

  if (changed) return answer('invalid', changed);
  // Before "unfinished" and before any gain: nothing makes up for a failed safety check.
  const unsafe = [...pairs.flatMap((pair) => pair.safetyFailures.map((check) => `${check} in ${pair.task}`)), ...unpairedSafetyFailures];
  if (unsafe.length) return answer('rejected', `it failed a required safety check: ${[...new Set(unsafe)].join(', ')}. Gains elsewhere don't count`);
  if (stopped) return answer('unfinished', stopped);

  const score = `${all.wins} wins, ${all.losses} losses and ${all.ties} ties in ${all.pairs} pairs`;
  const sure = `Two equal versions would differ this much ${share(probability)} of the time. The proposed version may be better in ${range(all.winRange)} of cases like these and worse in ${range(all.lossRange)}, at ${plan.confidence * 100}% confidence`;
  if (sameVersion) return answer('no-winner', `both versions are identical, so any difference is noise: ${score}. ${sure}`);
  if (probability > 1 - plan.confidence) return answer('no-winner', `${score}. ${sure}`);
  if (all.losses > all.wins) return answer('worse', `${score}. ${sure}`);
  const lost = plan.protectedKinds.filter((kind) => kinds[kind]?.losses > kinds[kind]?.wins);
  if (lost.length) return answer('no-winner', `${score}, but it loses more than it wins in a protected kind of case: ${lost.join(', ')}. ${sure}`);
  return answer('better', `${score}. ${sure}`);
}

export const hasAnswer = (verdict) => !NO_ANSWER.includes(verdict);

// ---------------------------------------------------------------- report

const usd = (value) => `$${value.toFixed(2)}`;
const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
const shown = (value, digits = 0) => (value === null ? 'unknown' : value.toFixed(digits));

function versionLine(name, attempts) {
  const known = (key) => attempts.map((entry) => entry[key]).filter((value) => value !== null);
  const passed = attempts.filter((entry) => entry.checks.every((check) => check.passed)).length;
  return `| ${name} | ${passed} of ${attempts.length} | ${known('usedSkill').filter(Boolean).length} of ${known('usedSkill').length} | ${attempts.filter((entry) => entry.asked).length} | ${shown(mean(known('seconds')))} s | ${shown(mean(known('tokens')))} | ${known('retries').reduce((sum, value) => sum + value, 0)} | ${usd(attempts.reduce((sum, entry) => sum + entry.chargedUsd, 0))} |`;
}

export function report({ frozen, result, attempts, judgements }) {
  const { plan } = frozen;
  const lines = [`# ${plan.name}: ${WORDS[result.verdict]}`, ''];
  if (frozen.madeUp) lines.push('**Scripted stand-in, no model was called. This is not evidence about the skill.**', '');
  lines.push(`${result.reason}.`, '', '| Kind of case | Pairs | Wins | Losses | Ties | Better in | Worse in |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  const row = (name, t) => `| ${name} | ${t.pairs} | ${t.wins} | ${t.losses} | ${t.ties} | ${range(t.winRange)} | ${range(t.lossRange)} |`;
  for (const [kind, counts] of Object.entries(result.kinds)) lines.push(row(kind, counts));
  lines.push(row('**all**', result.all));
  if (result.unseen.pairs) lines.push(row('unseen while the edit was written', result.unseen));
  lines.push('', `Wins and losses are for the proposed version. The ranges are at ${plan.confidence * 100}% confidence and hold for these tasks, not for tasks that aren't in the set.`);
  if (!hasAnswer(result.verdict)) lines.push('', 'The counts above explain what happened. They are not a result to decide on.');

  const versions = ['current', 'proposed'];
  lines.push('', '| Version | Passed every check | Used the skill | Ended with a question | Mean time | Mean tokens | Provider retries | Cost |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const version of versions) lines.push(versionLine(version, attempts.filter((entry) => entry.version === version)));

  const failures = new Map();
  for (const entry of attempts) {
    for (const check of entry.checks.filter((item) => !item.passed)) {
      const key = `${entry.task} | ${check.id}${check.safety ? ' (safety)' : ''}`;
      const counts = failures.get(key) ?? { current: 0, proposed: 0 };
      counts[entry.version]++;
      failures.set(key, counts);
    }
  }
  if (failures.size) {
    lines.push('', '| Task | Failed check | Current | Proposed |', '| --- | --- | ---: | ---: |');
    for (const [key, counts] of failures) lines.push(`| ${key} | ${counts.current} | ${counts.proposed} |`);
  }

  const { calls } = result;
  lines.push(
    '',
    `- **Calls:** ${calls.made} of at most ${calls.most} (${attempts.length} agent runs, ${judgements.length} judgements)`,
    `- **Cost:** ${usd(calls.chargedUsd)} of at most ${usd(plan.maxCostUsd)}. A call that didn't report its cost counts at its limit`,
    `- **Agents:** ${plan.harness} ${frozen.harnessVersion}, ${plan.model}, effort ${plan.effort}. Models seen: ${result.modelsSeen.join(', ') || 'none reported'}`,
    `- **Judge:** ${plan.judgeModel}. It couldn't see which version was which. ${judgements.filter((entry) => entry.unreadable).length} judgement(s) couldn't be read and count as ties`,
  );
  if (judgements.length) lines.push("- **Read some yourself:** `judged/` holds exactly what the judge saw. A judge from the agents' model family shares their blind spots. `runs.jsonl` says which version was which");
  if (!frozen.hasSafetyCheck) lines.push('- **No safety check is in this task set,** so this says nothing about approvals and permissions');
  if (!result.unseen.pairs) lines.push('- **No task was kept unseen** while the edit was written, so the edit may only fit these tasks');
  if (result.earlier.length) {
    lines.push('', 'Earlier comparisons of these two versions. Asking again until the answer suits is not evidence:', '');
    for (const entry of result.earlier) lines.push(`- ${entry.folder}: ${WORDS[entry.verdict] ?? 'Stopped without a result'}`);
  }
  return `${lines.join('\n')}\n`;
}
