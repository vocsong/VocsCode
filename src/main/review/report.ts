/** What a reviewer's last message says, checked before any of it counts. Written by a model, so it is data until then. */
import { z } from 'zod';
import { FINDING_CLASSES, type ReviewAxis, type ReviewFinding, type ReviewStatus } from '../../shared/review';
import { redactSecrets } from '../log';

const line = (max: number) => z.string().trim().min(1).max(max);
const reportSchema = z.object({
  schemaVersion: z.literal(1),
  axis: z.string(),
  outcome: z.enum(['pass', 'changes_requested', 'inconclusive']),
  findings: z.array(z.object({
    id: z.string().regex(/^[A-Za-z][\w-]{0,19}$/),
    classification: z.enum(FINDING_CLASSES),
    impact: line(2_000), location: line(500), expected: line(4_000), observed: line(4_000),
    path: z.array(line(1_000)).max(30).default([]),
    test: z.object({ file: line(300), name: line(300), body: line(20_000), failsWith: z.string().trim().min(4).max(500) }).nullish()
  })).max(40),
  inspected: z.array(line(500)).max(2_000),
  limitations: z.array(line(1_000)).max(50).default([])
});

export interface Report {
  status: Extract<ReviewStatus, 'passed' | 'changes' | 'inconclusive'>;
  detail?: string;
  findings: Omit<ReviewFinding, 'v' | 'id' | 'attemptId'>[];
  inspected: string[];
  limitations: string[];
}

/** The one JSON block of a message. A test in it may hold fences of its own, so the widest reading goes first. */
function jsonOf(text: string): unknown {
  const last = text.lastIndexOf('```');
  const starts = [...text.matchAll(/```json\s*\n/g)].map((match) => match.index + match[0].length).filter((at) => at < last);
  const tries = [text, ...starts.map((at) => text.slice(at, last))];
  for (const part of tries) {
    try { return JSON.parse(part); } catch { continue; }
  }
  return undefined;
}

/** As the project names it: `source/src/a.ts` and `./src/a.ts` are `src/a.ts`. */
const plainName = (name: string): string => name.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/^source\//, '');
const fileOf = (location: string): string => plainName(location).replace(/(?::\d+(?:-\d+)?)+$|#L\d+(?:-L?\d+)?$/, '');

/** A new test may only be a file inside the project. */
export function safeTestFile(name: string): boolean {
  return !/^[/~]|[<>:"|?*\u0000-\u001f]/.test(name) && name.split('/').every((part) => part && part !== '.' && part !== '..' && !/^\.git$/i.test(part) && !/[. ]$/.test(part));
}

/** `known`: the files of the reviewed commit, and those it changed or removed. `beside`: what was put beside them, which can be read and has no defects of its own. Anything else shows that the report is about something else. */
export function readReport(text: string, axis: ReviewAxis, known: ReadonlySet<string>, beside: ReadonlySet<string>): { report: Report } | { problem: string } {
  const raw = jsonOf(text);
  if (raw === undefined) return { problem: 'The last message holds no JSON block that can be read.' };
  const parsed = reportSchema.safeParse(raw);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    return { problem: `The report has the wrong form at ${issue?.path.join('.') || 'the top'}: ${issue?.message ?? 'unknown'}.` };
  }
  const { data } = parsed;
  if (data.axis !== axis) return { problem: `The report is for “${data.axis.slice(0, 40)}”, not for “${axis}”.` };
  const ids = data.findings.map(({ id }) => id);
  if (new Set(ids).size !== ids.length) return { problem: 'Two findings have the same id.' };
  // One name can be both, in a project with an `input` folder. Without `source/` it means what was put beside the commit.
  const isBeside = (name: string) => !/^(?:\.[\\/])*source[\\/]/.test(name) && beside.has(fileOf(name));
  const inspected = [...new Set(data.inspected.map(plainName))];
  const foreign = [...data.inspected.filter((name) => !isBeside(name)).map(plainName), ...data.findings.map(({ location }) => fileOf(location))].find((name) => !known.has(name)) ?? data.findings.find(({ location }) => isBeside(location))?.location;
  if (foreign !== undefined) return { problem: `“${foreign.slice(0, 200)}” is no file of this commit.` };
  const unsafe = data.findings.find(({ test }) => test && !safeTestFile(plainName(test.file)));
  if (unsafe) return { problem: `The test of ${unsafe.id} is not a file inside the project.` };
  const clean = (value: string) => redactSecrets(value);
  const findings = data.findings.map(({ id, test, location, ...finding }): Report['findings'][number] => ({
    ref: id, classification: finding.classification, impact: clean(finding.impact), location: plainName(location), expected: clean(finding.expected), observed: clean(finding.observed), path: finding.path.map(clean),
    ...(test ? { test: { file: plainName(test.file), name: clean(test.name), body: clean(test.body), failsWith: clean(test.failsWith) } } : {}),
    actionable: blocks(finding) && (!!test || finding.path.length > 0)
  }));
  const settled = settle(data.outcome, findings, data.inspected.filter((name) => !isBeside(name)).length);
  return { report: { ...settled, findings, inspected, limitations: data.limitations.map(clean) } };
}

const blocks = ({ classification }: Pick<ReviewFinding, 'classification'>): boolean => classification === 'defect' || classification === 'criterion';

/** The outcome that the findings bear out. A reviewer's word alone never makes a pass. */
function settle(outcome: 'pass' | 'changes_requested' | 'inconclusive', findings: Report['findings'], read: number): Pick<Report, 'status' | 'detail'> {
  const blocking = findings.some(blocks);
  if (outcome === 'inconclusive') return { status: 'inconclusive', detail: 'The reviewer could not judge this change.' };
  if (outcome === 'pass') {
    if (blocking) return { status: 'inconclusive', detail: 'The reviewer passed it and named a defect all the same.' };
    return read ? { status: 'passed' } : { status: 'inconclusive', detail: 'The reviewer passed it without naming a file it read.' };
  }
  if (blocking) return { status: 'changes' };
  // A preference forces no change. Anything else it could not show stays open.
  return findings.length && findings.every(({ classification }) => classification === 'taste') ? { status: 'passed' } : { status: 'inconclusive', detail: 'The reviewer asked for changes and showed no defect.' };
}

/** Sent once, into the same session. */
export const correctionText = (problem: string): string => `Your report could not be read. ${problem.replaceAll('@', '(at)')} Send the whole report again as one JSON block in the form you were given, and nothing else. Do not change what you found.`;
