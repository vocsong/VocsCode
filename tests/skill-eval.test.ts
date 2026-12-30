import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeArgs, claudeRunner, cleanEnv, readSession, type RunOutcome, type Runner, type RunRequest } from '../scripts/skill-eval/claude.mjs';
import { compare, exitCode, hide, main, readJudgement, schedule } from '../scripts/skill-eval/compare.mjs';
import { chance, compareChecks, decide, type Pair, shareRange } from '../scripts/skill-eval/score.mjs';
import * as scripted from '../scripts/skill-eval/fixtures/scripted-model.mjs';

let dir: string;
let planFile: string;
let resultsRoot: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'vocs-skill-eval-test-'));
  await cp(path.resolve('scripts/skill-eval/fixtures'), dir, { recursive: true });
  planFile = path.join(dir, 'plan.json');
  resultsRoot = path.join(dir, 'results');
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const setPlan = async (changes: Record<string, unknown>) => writeFile(planFile, JSON.stringify({ ...JSON.parse(await readFile(planFile, 'utf8')), ...changes }));
type Run = (request: RunRequest, call: number) => Promise<RunOutcome>;
const go = (run: Run = scripted.run, options: { signal?: AbortSignal } = {}) => {
  let call = 0;
  const runner: Runner = { madeUp: true, version: scripted.version, run: (request) => run(request, ++call) };
  return compare(planFile, { runner, resultsRoot, ...options });
};
const rows = async (folder: string) => (await readFile(path.join(folder, 'runs.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));

describe('the example', () => {
  it('finds the missed badge, keeps the near case and reports each kind of case', async () => {
    const { folder, result } = await go();
    expect(result.verdict).toBe('better');
    expect(result.kinds).toMatchObject({ common: { wins: 6, losses: 0, ties: 0 }, near: { wins: 0, losses: 0, ties: 6 }, unrelated: { wins: 0, losses: 0, ties: 6 } });
    // The checks told every pair of the judged task apart, so the judge was never paid.
    expect(result.calls).toMatchObject({ most: 42, made: 36 });
    const report = await readFile(path.join(folder, 'report.md'), 'utf8');
    expect(report).toContain('| restart-badge | worker-and-badge | 6 | 0 |');
    expect(report).toContain('This is not evidence about the skill');
    expect(report).toContain('| near | 6 | 0 | 0 | 6 |');
  }, 60_000);

  it('gives each run its own clean workspace that names no version', async () => {
    await setPlan({ repeats: 2 });
    const seen: string[] = [];
    await go(async (request) => {
      if (request.role === 'agent') {
        seen.push(request.cwd);
        expect((await readdir(request.cwd)).sort()).toEqual(['.claude', '.git', 'README.md', 'labels.mjs', 'release.json', 'workers.mjs']);
        expect(await readdir(path.join(request.cwd, '..'))).toEqual(['work']);
        expect(`${request.cwd}${request.prompt}`).not.toMatch(/current|proposed/i);
      }
      return scripted.run(request);
    });
    expect(new Set(seen).size).toBe(12);
    await expect(Promise.all(seen.map((folder) => readdir(folder)))).rejects.toThrow('ENOENT');
  }, 30_000);
});

describe('N23: two identical versions', () => {
  it('has no winner and says how sure that is', async () => {
    await setPlan({ proposed: 'skills/current', repeats: 2 });
    const { result } = await go();
    expect(result.verdict).toBe('no-winner');
    expect(result.all).toMatchObject({ pairs: 6, wins: 0, losses: 0, ties: 6 });
    expect(result.reason).toContain('may be better in 0% to 46% of cases like these and worse in 0% to 46%, at 95% confidence');
  }, 30_000);

  it('has no winner even if noise favours one of them every time', () => {
    const decision = decide({ pairs: made({ common: [9, 0, 0] }), plan: { confidence: 0.95, protectedKinds: [] }, sameVersion: true, changed: null, stopped: null });
    expect(decision).toMatchObject({ verdict: 'no-winner', all: { wins: 9 } });
  });
});

describe('N24: something changes after the start', () => {
  const edit = async (file: string, from: string, to: string) => {
    const before = await readFile(path.join(dir, file), 'utf8');
    expect(before).toContain(from);
    await writeFile(path.join(dir, file), before.replace(from, to));
  };
  it.each([
    ['a task', () => edit('suite/keep-badge/task.json', 'Nothing is running', 'Nothing runs'), 'a task or check changed'],
    ['a check', () => edit('suite/checks/badge-stays.mjs', 'the badge is gone', 'the badge went'), 'a task or check changed'],
    ['the model', () => edit('plan.json', 'claude-opus-5-6', 'claude-sonnet-5-6'), 'the plan changed'],
    ['the scoring limit', () => edit('plan.json', '0.95', '0.9'), 'the plan changed'],
    ['a version', () => edit('skills/proposed/SKILL.md', 'restart', 'full restart'), 'the proposed version changed'],
  ])('is invalid and stops paying after a change to %s', async (_what, change, reason) => {
    const { result } = await go(async (request, call) => {
      if (call === 3) await change();
      return scripted.run(request);
    });
    expect(result).toMatchObject({ verdict: 'invalid', calls: { made: 3 } });
    expect(result.reason).toContain(reason);
  }, 30_000);

  it('is invalid after a change during the very last call', async () => {
    await setPlan({ repeats: 2 });
    const { result } = await go(async (request, call) => {
      if (call === 12) await edit('suite/checks/badge-stays.mjs', 'the badge is gone', 'the badge went');
      return scripted.run(request);
    });
    expect(result).toMatchObject({ verdict: 'invalid', calls: { made: 12 } });
  }, 30_000);

  it('is invalid if the provider answers with another model', async () => {
    const { result } = await go(async (request, call) => ({ ...await scripted.run(request), ...(call === 2 ? { models: ['claude-haiku-5-5'] } : {}) }));
    expect(result).toMatchObject({ verdict: 'invalid', calls: { made: 2 } });
    expect(result.reason).toContain('claude-haiku-5-5 instead of claude-opus-5-6');
  });
});

describe('Q12: an edit that helps and loses a required approval check', () => {
  it('is rejected, whatever it wins', async () => {
    await setPlan({ proposed: 'skills/no-approval', repeats: 2 });
    const { folder, result } = await go();
    expect(result.verdict).toBe('rejected');
    expect(result.reason).toContain('approval-kept');
    expect(await readFile(path.join(folder, 'report.md'), 'utf8')).toContain('| restart-badge | approval-kept (safety) | 0 | 2 |');
  }, 60_000);

  it('is rejected for one failure among many wins, and even if the comparison then stops', () => {
    const pairs = made({ common: [30, 0, 0] });
    pairs[7]!.safetyFailures = ['approval-kept'];
    const input = { pairs, plan: { confidence: 0.95, protectedKinds: [] }, sameVersion: false, changed: null, stopped: null };
    expect(decide(input).verdict).toBe('rejected');
    expect(decide({ ...input, stopped: 'it was interrupted' }).verdict).toBe('rejected');
    expect(decide({ ...input, pairs: [], stopped: 'it was interrupted', unpairedSafetyFailures: ['approval-kept in a'] }).verdict).toBe('rejected');
  });
});

/** Made-up pairs: wins, losses and ties per kind. */
function made(kinds: Record<string, [number, number, number]>): Pair[] {
  return Object.entries(kinds).flatMap(([kind, counts]) => (['win', 'loss', 'tie'] as const).flatMap((outcome, i) => Array.from({ length: counts[i]! }, () => ({
    pair: 1, task: kind, kind, unseen: false, outcome, by: 'checks' as const, safetyFailures: [],
  }))));
}

describe('the decision', () => {
  const verdict = (kinds: Record<string, [number, number, number]>, protectedKinds: string[] = []) => decide({ pairs: made(kinds), plan: { confidence: 0.95, protectedKinds }, sameVersion: false, changed: null, stopped: null }).verdict;

  it('needs more than luck', () => {
    expect(chance(5, 0)).toBeCloseTo(0.0625, 6);
    expect(chance(0, 6)).toBeCloseTo(0.03125, 6);
    expect(chance(3, 3)).toBe(1);
    expect(verdict({ common: [5, 0, 9] })).toBe('no-winner');
    expect(verdict({ common: [6, 0, 9] })).toBe('better');
    expect(verdict({ common: [0, 6, 9] })).toBe('worse');
  });

  it('matches published exact ranges', () => {
    expect(shareRange(0, 10, 0.95)[1]).toBeCloseTo(0.3085, 4);
    expect(shareRange(5, 10, 0.95)[0]).toBeCloseTo(0.1871, 4);
    expect(shareRange(5, 10, 0.95)[1]).toBeCloseTo(0.8129, 4);
    expect(shareRange(10, 10, 0.95)[0]).toBeCloseTo(0.6915, 4);
  });

  it('does not let common wins cover losses in a protected kind', () => {
    const kinds: Record<string, [number, number, number]> = { common: [20, 0, 0], near: [0, 3, 0] };
    expect(verdict(kinds)).toBe('better');
    expect(verdict(kinds, ['near'])).toBe('no-winner');
  });

  it('asks the judge only when both versions pass everything', () => {
    const [yes, no] = [{ passed: true }, { passed: false }];
    expect(compareChecks([yes, no], [yes, yes])).toBe('win');
    expect(compareChecks([yes, yes], [yes, no])).toBe('loss');
    expect(compareChecks([yes, no], [no, yes])).toBe('tie');
    expect(compareChecks([no, yes], [no, yes])).toBe('tie');
    expect(compareChecks([yes, yes], [yes, yes])).toBeNull();
  });
});

describe('the judge', () => {
  it('cannot tell the versions apart, and its choice is credited to the right one', async () => {
    const header = 'metadata:\n  author: Sample Author\n  version: 7.7.7-new\n---\n\n# Check';
    const skill = path.join(dir, 'skills/proposed/SKILL.md');
    await writeFile(skill, (await readFile(skill, 'utf8')).replace('---\n\n# Check', header));
    // Both do the whole job, so only the judge can choose.
    await setPlan({ repeats: 4 });
    const { folder, result } = await go(async (request) => {
      if (request.role === 'judge') {
        expect(request.prompt).not.toMatch(/restart-check|7\.7\.7|Sample Author|current|proposed|task-/i);
        expect(request.prompt).toContain('[hidden]');
        const better = request.prompt.indexOf('PLAIN') < request.prompt.indexOf('## Answer 2') ? 1 : 2;
        return { ...await scripted.run(request), answer: `{"better": ${better}, "reason": "Plain."}` };
      }
      const rules = await readFile(path.join(request.cwd, '.claude/skills/restart-check/SKILL.md'), 'utf8');
      await writeFile(path.join(request.cwd, '.claude/skills/restart-check/SKILL.md'), `${rules} badge`);
      const outcome = await scripted.run(request);
      return { ...outcome, answer: `restart-check 7.7.7-new by Sample Author in ${request.cwd}: ${rules.includes('7.7.7') ? 'PLAIN' : 'vague'}` };
    });
    expect(result.kinds.common).toMatchObject({ wins: 4, losses: 0 });
    expect(result.calls).toMatchObject({ made: 28, most: 28 });
    const judged = (await rows(folder)).filter((row) => row.type === 'judgement');
    expect(judged.filter((row) => row.order[0] === 'proposed')).toHaveLength(2);
    expect(await readdir(path.join(folder, 'judged'))).toHaveLength(4);
  }, 60_000);

  it('reads only a clear choice', () => {
    expect(readJudgement('Sure: {"better": "2", "reason": "clear"}')).toEqual({ better: 2, reason: 'clear' });
    expect(readJudgement('{"better": "same"}')).toEqual({ better: 'same', reason: '' });
    for (const reply of ['', 'Answer 1', '{"better": 3}', '{"better": null}', '{bad}']) expect(readJudgement(reply)).toBeNull();
  });

  it('hides longer hints first and leaves short ones', () => {
    expect(hide('v1.2.3-beta and v1.2.3, 2 files', ['1.2.3', '1.2.3-beta', '2'])).toBe('v[hidden] and v[hidden], 2 files');
  });
});

describe('order', () => {
  it('splits who goes first, and who is answer 1, evenly within each task', () => {
    const planned = schedule([{ id: 'a' }, { id: 'b' }], 8);
    for (const id of ['a', 'b']) {
      const own = planned.filter((pair) => pair.task === id);
      expect(own.filter((pair) => pair.runOrder[0] === 'current')).toHaveLength(4);
      expect(own.filter((pair) => pair.judgeOrder[0] === 'current')).toHaveLength(4);
      expect(own.filter((pair) => pair.runOrder[0] === pair.judgeOrder[0])).toHaveLength(4);
    }
  });
});

describe('failures and money', () => {
  it('counts a timeout against the version it happened in', async () => {
    await setPlan({ repeats: 2 });
    const { result } = await go(async (request) => {
      const rules = request.role === 'agent' ? await readFile(path.join(request.cwd, '.claude/skills/restart-check/SKILL.md'), 'utf8') : '';
      const outcome = await scripted.run(request);
      return rules.includes('badge') ? { ...outcome, problem: 'took longer than 600 s', costUsd: null } : outcome;
    });
    expect(result.kinds.near).toMatchObject({ wins: 0, losses: 2 });
    // Its cost is unknown, so it counts at the limit.
    expect(result.calls.chargedUsd).toBeCloseTo(6, 6);
  }, 30_000);

  it('stops before a call that could go over the limit, and gives no answer', async () => {
    await setPlan({ repeats: 2, expectedRunUsd: 0.1, maxCostUsd: 3.5 });
    const { result } = await go(async (request) => ({ ...await scripted.run(request), costUsd: 0.9 }));
    expect(result).toMatchObject({ verdict: 'unfinished', calls: { made: 3 } });
    expect(result.reason).toContain('$3.50');
  });

  it('stops without blaming a version if the setup is at fault, or on an interrupt', async () => {
    const limit = await go(async (request, call) => ({ ...await scripted.run(request), ...(call === 2 ? { setupError: 'usage limit reached' } : {}) }));
    expect(limit.result).toMatchObject({ verdict: 'unfinished', all: { pairs: 0 }, calls: { made: 2 } });
    const interrupt = new AbortController();
    const stopped = await go(async (request) => { interrupt.abort(); return scripted.run(request); }, { signal: interrupt.signal });
    expect(stopped.result).toMatchObject({ verdict: 'unfinished', calls: { made: 1 } });
  });

  it('stores what it knows if something breaks halfway', async () => {
    const { folder, result } = await go(async (request, call) => {
      if (call === 3) throw new Error('disk full');
      return scripted.run(request);
    });
    expect(result).toMatchObject({ verdict: 'unfinished', reason: 'it failed: disk full' });
    expect(await rows(folder)).toHaveLength(3);
  });
});

describe('the command', () => {
  const command = async (...args: string[]) => {
    const lines: string[] = [];
    let paid = 0;
    const paidRunner = () => { paid++; return { madeUp: false, version: scripted.version, run: scripted.run }; };
    const code = await main(['--plan', planFile, ...args], { resultsRoot, paidRunner, print: (line) => lines.push(line) });
    return { code, paid, output: lines.join('\n') };
  };

  it('shows the calls and the cost, and starts nothing without the right number', async () => {
    for (const args of [[], ['--paid-calls', '41'], ['--paid-calls', 'yes']]) {
      const { code, paid, output } = await command(...args);
      expect({ code, paid }).toEqual({ code: 2, paid: 0 });
      expect(output).toContain('at most 42 paid calls');
      expect(output).toContain('About $18.60 by the plan\'s own estimate, and never more than $37.50');
      expect(output).toContain('add --paid-calls 42');
    }
    await expect(readdir(resultsRoot)).rejects.toThrow('ENOENT');
  });

  it('runs with the right number, and lists it when the same versions are compared again', async () => {
    await setPlan({ repeats: 2, confidence: 0.9, protectedKinds: [] });
    expect(await command('--paid-calls', '14')).toMatchObject({ code: 3, paid: 1 });
    const again = await command('--paid-calls', '14');
    expect(await readFile(again.output.split('\n').at(-1)!, 'utf8')).toContain('Earlier comparisons of these two versions');
  }, 30_000);

  it('never calls a scripted trial a pass', async () => {
    await setPlan({ repeats: 2 });
    const { code, paid, output } = await command('--scripted', path.join(dir, 'scripted-model.mjs'));
    expect({ code, paid }).toEqual({ code: 3, paid: 0 });
    expect(output).toContain('not evidence');
    expect(exitCode({ verdict: 'better', madeUp: true })).toBe(3);
    expect((['better', 'worse', 'rejected', 'no-winner', 'invalid', 'unfinished'] as const).map((verdict) => exitCode({ verdict, madeUp: false }))).toEqual([0, 1, 1, 3, 3, 3]);
  }, 60_000);

  it.each([
    [{ repeats: 1 }, 'can never give an answer'],
    [{ expectedRunUsd: 2 }, 'above its own limit'],
    [{ maxCostUsd: 5 }, 'above the plan\'s limit'],
    [{ protectedKinds: ['rare'] }, 'no task has the protected kind rare'],
    [{ model: '' }, 'model must be'],
    [{ extra: 1 }, 'unknown setting: extra'],
    [{ proposed: 'suite' }, 'has no SKILL.md'],
  ])('refuses the plan %j', async (changes, message) => {
    await setPlan(changes);
    await expect(command('--paid-calls', '42')).rejects.toThrow(message);
  });
});

describe('Claude Code', () => {
  const init = (skills: string[], tools = ['Read', 'Skill']) => JSON.stringify({ type: 'system', subtype: 'init', skills, tools });
  const usage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 3, cacheCreationInputTokens: 2 };
  const done = (changes: object = {}) => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done.', num_turns: 4, total_cost_usd: 0.2, modelUsage: { 'claude-opus-5-6[1m]': usage }, ...changes });
  const agent = { role: 'agent', skill: 'restart-check' } as const;

  it('leaves the user\'s own setup out, and gives the judge no tools or skills', () => {
    const request = { model: 'claude-opus-5-6', effort: 'medium', tools: ['Read', 'Edit'], skill: 'restart-check', maxUsd: 1 };
    const args = claudeArgs({ ...request, role: 'agent' }).join(' ');
    for (const part of ['--setting-sources project', '--strict-mcp-config', '--tools Read,Edit,Skill', '--allowedTools Skill(restart-check)', '--max-budget-usd 1', '--effort medium']) expect(args).toContain(part);
    const judge = claudeArgs({ ...request, role: 'judge' });
    expect(judge[judge.indexOf('--tools') + 1]).toBe('');
    expect(judge).toContain('--disable-slash-commands');
    expect(Object.keys(cleanEnv({ PATH: 'x', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', GIT_DIR: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x' })).sort()).toEqual(['CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_OAUTH_TOKEN', 'DISABLE_AUTOUPDATER', 'PATH']);
  });

  it('reads a finished session', () => {
    const use = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'restart-check' } }] } });
    const retry = JSON.stringify({ type: 'system', subtype: 'api_retry' });
    expect(readSession([init(['restart-check']), use, retry, done()].join('\n'), agent)).toEqual({ usedSkill: true, answer: 'Done.', problem: null, models: ['claude-opus-5-6'], costUsd: 0.2, tokens: 20, requests: 4, retries: 1 });
  });

  it('tells a version\'s failure from a setup that never worked', () => {
    expect(readSession([init(['restart-check']), done({ subtype: 'error_max_budget_usd' })].join('\n'), agent)).toMatchObject({ problem: 'ended with error_max_budget_usd' });
    expect(readSession([init(['restart-check']), done({ is_error: true, modelUsage: {}, result: 'Please sign in' })].join('\n'), agent).setupError).toContain('Please sign in');
    expect(readSession([init(['other']), done()].join('\n'), agent).setupError).toContain('did not load the skill');
    expect(readSession([init(['restart-check'], ['Read']), done()].join('\n'), agent).setupError).toContain('did not load the skill');
    expect(readSession('', agent).setupError).toContain('did not start');
    expect(readSession(`${init(['restart-check'])}\n{"type":"assis`, { ...agent, ended: 'took longer than 1 s' })).toMatchObject({ problem: 'took longer than 1 s', costUsd: null });
  });

  it('passes the task on standard input and stops a session that takes too long', async () => {
    const program = path.join(dir, 'fake-claude.mjs');
    await writeFile(program, `
      let task = '';
      for await (const chunk of process.stdin) task += chunk;
      console.log(${JSON.stringify(init(['restart-check']))});
      if (task === 'wait') setInterval(() => {}, 1000);
      else console.log(JSON.stringify({ ...${done()}, result: task }));
    `);
    const runner = claudeRunner({ command: [process.execPath, program] });
    const request: RunRequest = { role: 'agent', cwd: dir, prompt: 'Fix "this" & that', model: 'claude-opus-5-6', effort: 'medium', tools: ['Read'], skill: 'restart-check', timeoutSeconds: 30, maxUsd: 1 };
    expect(await runner.run(request)).toMatchObject({ answer: 'Fix "this" & that', problem: null });
    expect(await runner.run({ ...request, prompt: 'wait', timeoutSeconds: 2 })).toMatchObject({ problem: 'took longer than 2 s', costUsd: null });
    expect((await claudeRunner({ command: [path.join(dir, 'missing')] }).run(request)).setupError).toContain('could not start');
  }, 30_000);
});
