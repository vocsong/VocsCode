/**
 * What the recorded output of a check says. Nothing here starts anything: it gets text and gives a verdict. That text
 * comes from the project's own code, so it is size-limited, read once from start to end, and never shown or followed.
 * Only proof that something was checked is a pass. Everything else that isn't a clear failure is unknown.
 */
import type { CheckRun } from '../../../shared/verification';

/** How one run ended, as whoever ran it recorded it. */
export interface RecordedRun {
  /** null: it was stopped, or never started. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Content of the file the check writes. It must be from this run: remove an older one first. */
  report?: string;
}

export interface RecordedResult extends Pick<CheckRun, 'tests'> {
  result: 'passed' | 'failed' | 'unknown';
  /** In plain words. Holds numbers from the output, and none of its text. */
  why: string;
}

export interface ResultReader {
  /** What the command needs besides, so that its output can be read. `{report}` is a file of the caller's choice. */
  adds: readonly string[];
  /** Where the check writes its report if that can't be chosen, from the folder it runs in. */
  report?: string;
  read(run: RecordedRun): RecordedResult;
}

const MOST_CHARACTERS = 8 * 1024 * 1024;
const NO_TESTS: CheckRun['tests'] = { expected: null, run: null, skipped: null, failed: null };
const COLOURS = /\u001b\[[\d;]*m/g;

export const passed = (why: string, tests = NO_TESTS): RecordedResult => ({ result: 'passed', tests, why });
export const failed = (why: string, tests = NO_TESTS): RecordedResult => ({ result: 'failed', tests, why });
export const unknown = (why: string, tests = NO_TESTS): RecordedResult => ({ result: 'unknown', tests, why });
export const UNREADABLE = unknown('Its output is missing, damaged or not in the expected format.');

export const many = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
export const linesOf = (text: string): string[] => text.split(/\r?\n/);
export const sum = (numbers: readonly number[]): number => numbers.reduce((total, n) => total + n, 0);

const NOT_THERE = [
  /: No module named [\w.]+\s*$/m, /^error: no such (?:sub)?command: /m, /^error: '[\w.-]+' is not installed for the toolchain /m,
  /^error: toolchain '[^'\n]*' is not installed/m, / is not recognized as an internal or external command/, /: (?:command )?not found\s*$/m
];

/** `look` says what the output means by itself. Here it is held against how the run ended. */
export function reader(tool: string, look: (run: RecordedRun) => RecordedResult, needs: Partial<Pick<ResultReader, 'adds' | 'report'>> = {}): ResultReader {
  return {
    adds: [], ...needs,
    read({ exitCode, stdout, stderr, report }) {
      if (stdout.length + stderr.length + (report?.length ?? 0) > MOST_CHARACTERS) return unknown('Its output is too large to read.');
      if (exitCode === null) return unknown(`${tool} did not finish.`);
      let seen: RecordedResult;
      try {
        seen = look({ exitCode, stdout: stdout.replace(COLOURS, ''), stderr: stderr.replace(COLOURS, ''), ...(report === undefined ? {} : { report }) });
      } catch {
        seen = UNREADABLE;
      }
      if (seen.result === 'failed' || exitCode === 0) return seen;
      if (exitCode === 127 || exitCode === 9009 || NOT_THERE.some((pattern) => pattern.test(stderr))) return unknown(`${tool} is not installed here. The app installs nothing.`);
      return seen.result === 'passed' ? unknown(`Its output looks fine, but it ended with error code ${exitCode}.`, seen.tests) : seen;
    }
  };
}

/** A verdict on counted tests. Skipped ones are said, and a run of nothing else is no pass. */
export function byTests(total: number, failures: number, skipped: number): RecordedResult {
  const tests = { expected: total, run: total - skipped, skipped, failed: failures };
  if (failures) return failed(`${many(failures, 'test')} failed.`, tests);
  if (!total) return unknown('It found no tests.', tests);
  if (tests.run <= 0) return unknown('Every test was skipped.', tests);
  return passed(`${many(tests.run, 'test')} passed${skipped ? `, ${skipped} skipped` : ''}.`, tests);
}

const TAG = /<(\/?)([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/y;
const count = (attributes: string, name: string): number => Number(new RegExp(`\\s${name}\\s*=\\s*["'](\\d{1,9})["']`).exec(attributes)?.[1] ?? NaN);

/** A JUnit report. Both what it lists and what it says about that are counted: where they differ, something is missing. */
export function junit(text: string | undefined): RecordedResult {
  if (!text) return UNREADABLE;
  const open: string[] = [];
  const said = { tests: 0, bad: 0, skipped: 0 };
  const listed = { tests: 0, bad: 0, skipped: 0 };
  let roots = 0;
  for (let at = text.indexOf('<'); at >= 0; at = text.indexOf('<', at)) {
    const [, end] = ([['<!--', '-->'], ['<![CDATA[', ']]>'], ['<?', '?>']] as const).find(([start]) => text.startsWith(start, at)) ?? [];
    if (end) {
      const close = text.indexOf(end, at);
      if (close < 0) return UNREADABLE;
      at = close + end.length;
      continue;
    }
    // Anything else, such as a DOCTYPE with its entities, has no place in a report.
    TAG.lastIndex = at;
    const [tag, closes, name = '', attributes = '', empty] = TAG.exec(text) ?? [];
    if (!tag) return UNREADABLE;
    at += tag.length;
    if (closes) {
      if (open.pop() !== name) return UNREADABLE;
      continue;
    }
    const inside = open.at(-1);
    if (!inside && (roots++ || !/^testsuites?$/.test(name))) return UNREADABLE;
    if (name === 'testsuite' && (!inside || inside === 'testsuites')) {
      said.tests += count(attributes, 'tests');
      said.bad += count(attributes, 'failures') + count(attributes, 'errors');
      said.skipped += count(attributes, 'skipped');
    } else if (name === 'testcase') listed.tests++;
    else if (inside === 'testcase' && (name === 'failure' || name === 'error')) listed.bad++;
    else if (inside === 'testcase' && name === 'skipped') listed.skipped++;
    if (!empty) open.push(name);
  }
  if (!roots || open.length || Object.values(said).some(Number.isNaN)) return UNREADABLE;
  const failures = Math.max(said.bad, listed.bad);
  if (!failures && (said.tests !== listed.tests || said.skipped !== listed.skipped)) return UNREADABLE;
  return byTests(said.tests, failures, said.skipped);
}

/** It gives times, not a verdict. */
export const benchmark = (tool: string): ResultReader => reader(tool, () => unknown('A benchmark measures. By itself it neither passes nor fails.'));
