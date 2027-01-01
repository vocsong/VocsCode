/** Rust: what Cargo itself can check, and the tools a `Cargo.toml`, a settings file or a workflow names. */
import { z } from 'zod';
import type { AdapterCheck, AdapterResult, LanguageAdapter, ProjectFolder } from './adapter';
import { hasTable, inWorkflow, readToml, stringsIn, type Tables } from './config-text';
import { benchmark, byTests, failed, linesOf, many, passed, reader, sum, unknown, UNREADABLE, type RecordedResult } from './results';

const cargoLine = z.looseObject({
  reason: z.string(), success: z.boolean().optional(), package_id: z.string().optional(), message: z.looseObject({ level: z.string() }).optional()
});

/** `cargo check` and `cargo clippy`. What only belongs to other people's packages is no proof about this one. */
function compiler(stdout: string): RecordedResult {
  const lines = linesOf(stdout).filter(Boolean).map((line) => cargoLine.parse(JSON.parse(line)));
  const last = lines.at(-1);
  if (last?.reason !== 'build-finished' || last.success === undefined) return UNREADABLE;
  const errors = lines.filter(({ reason, message }) => reason === 'compiler-message' && message?.level === 'error').length;
  if (errors) return failed(`${many(errors, 'error')} found.`);
  if (!last.success) return unknown('It stopped without saying what is wrong.');
  const own = lines.filter(({ reason, package_id: id }) => reason === 'compiler-artifact' && id?.includes('path+file:')).length;
  return own ? passed(`${many(own, 'target')} checked, no errors.`) : unknown('It checked nothing of this project.');
}

/** One block per test program. Each has to end, and with as many results as it announced. */
function cargoTests(stdout: string, stderr: string): RecordedResult {
  const totals = { tests: 0, failed: 0, skipped: 0 };
  let announced: number | undefined;
  let blocks = 0;
  for (const line of linesOf(stdout)) {
    const start = /^running (\d{1,9}) tests?$/.exec(line);
    if (start) {
      if (announced !== undefined) return UNREADABLE;
      announced = Number(start[1]);
      continue;
    }
    const end = /^test result: (ok|FAILED)\. (\d{1,9}) passed; (\d{1,9}) failed; (\d{1,9}) ignored; (\d{1,9}) measured; (\d{1,9}) filtered out/.exec(line);
    if (!end) continue;
    const [ok = 0, bad = 0, ignored = 0, measured = 0, filtered = 0] = end.slice(2).map(Number);
    if (announced !== ok + bad + ignored + measured || (end[1] === 'FAILED') !== bad > 0) return UNREADABLE;
    totals.tests += announced + filtered;
    totals.failed += bad;
    totals.skipped += ignored + filtered;
    announced = undefined;
    blocks++;
  }
  if (!totals.failed) {
    if (announced !== undefined) return UNREADABLE;
    if (!blocks) return unknown('No tests ran. They may not have compiled.');
    if (linesOf(stderr).filter((line) => /^ +(?:Running|Doc-tests) /.test(line)).length > blocks) return unknown('Not every test program reported its tests.');
  }
  return byTests(totals.tests, totals.failed, totals.skipped);
}

function formatter(stdout: string): RecordedResult {
  const lines = linesOf(stdout);
  const differs = lines.filter((line) => line.startsWith('Diff in ')).length;
  if (differs) return failed(`${many(differs, 'place')} not formatted.`);
  const files = lines.filter((line) => /^\[[\w-]+ \(\d{4}\)\] "/.test(line)).length;
  return files ? passed(`${many(files, 'target')} formatted.`) : unknown('It does not say that it looked at any file.');
}

const number = z.number().int().nonnegative();
const outcomes = z.looseObject({ total_mutants: number, missed: number, caught: number, timeout: number, unviable: number, end_time: z.string().nullish() });
function mutants(report: string | undefined): RecordedResult {
  const { total_mutants: total, missed, caught, timeout, unviable, end_time: ended } = outcomes.parse(JSON.parse(report ?? ''));
  if (missed) return failed(`The tests miss ${many(missed, 'planted mistake')}.`);
  // The file is there from the start, and grows.
  if (!ended) return unknown('The run did not finish.');
  if (timeout || caught + unviable !== total) return unknown('Some planted mistakes have no clear result.');
  return caught ? passed(`The tests caught ${many(caught, 'planted mistake')}.`) : unknown('It tried no planted mistake.');
}

function kani(stdout: string): RecordedResult {
  const ends = linesOf(stdout).flatMap((line) => /^Complete - (\d{1,9}) successfully verified harnesses, (\d{1,9}) failures, (\d{1,9}) total\.$/.exec(line) ?? []).map(Number);
  const column = (at: number) => sum(ends.filter((_, index) => index % 4 === at));
  if (!ends.length) return unknown(/^No proof harnesses /m.test(stdout) ? 'It found no proofs.' : UNREADABLE.why);
  if (column(2)) return failed(`${many(column(2), 'proof')} failed.`);
  if (column(1) !== column(3)) return UNREADABLE;
  return column(3) ? passed(`${many(column(3), 'proof')} held, within the limits they set.`) : unknown('It found no proofs.');
}

const json = { adds: ['--message-format', 'json'] };
const LIBRARIES: readonly [dependency: string, detail: string][] = [
  ['proptest', 'proptest is a dependency. It tries many made-up inputs as part of cargo test, and proves nothing about the rest.'],
  ['loom', 'Loom is a dependency. It tries the orders threads can run in. Its tests usually need a setting of their own, so plain cargo test may leave them out.'],
  ['turmoil', 'Turmoil is a dependency. It plays a network with faults as part of cargo test, for the cases written there.']
];

/** `[dev-dependencies]`, `[target.'cfg(unix)'.dependencies]`, and one with a table of its own. */
function dependenciesOf(tables: Tables): Set<string> {
  const found = new Set<string>();
  for (const [name, keys] of tables) {
    const own = /(?:^|\.)(?:dev-|build-)?dependencies(?:\.([\w-]+))?$/.exec(name);
    if (own?.[1]) found.add(own[1]);
    else if (own) for (const key of keys.keys()) found.add(key);
  }
  return found;
}

async function read(folder: ProjectFolder): Promise<AdapterResult> {
  const text = await folder.read('Cargo.toml');
  if (text === undefined) return { checks: [] };
  const tables = readToml(text);
  const workspace = hasTable(tables, 'workspace');
  if (!tables || !workspace && !tables.has('package')) return { checks: [], notes: ['Cargo.toml is not valid, so its checks are unknown.'] };
  const all = workspace ? ' --workspace' : '';
  const file = 'Cargo.toml';
  const dependencies = dependenciesOf(tables);
  const inCi = (command: string) => inWorkflow(`cargo[ \\t]+(?:\\+\\S+[ \\t]+)?${command}`);
  const setUp = (names: readonly string[], ...sections: string[]) => names.find((name) => folder.files.has(name)) ?? (sections.some((name) => hasTable(tables, name)) ? file : undefined);

  const checks: AdapterCheck[] = [
    {
      kind: 'types', name: 'check', command: `cargo check${all}`, source: { file, detail: 'Cargo can check every package like this.' }, certainty: 'likely',
      program: 'cargo', inCi: inCi('check'), result: reader('Cargo', ({ stdout }) => compiler(stdout), json)
    },
    {
      kind: 'test', name: 'test', command: `cargo test${all}`, source: { file, detail: 'Cargo can test every package like this. Whether it has tests shows when they run.' }, certainty: 'likely',
      program: 'cargo', inCi: inCi('test'), result: reader('Cargo', ({ stdout, stderr }) => cargoTests(stdout, stderr))
    }
  ];
  const tool = (check: Omit<AdapterCheck, 'source' | 'certainty' | 'inCi'>, what: string, where: string | undefined, pattern: string) => checks.push({
    ...check, inCi: inCi(pattern), ...(where ? { source: { file: where, detail: `${what} is set up here.` }, certainty: 'sure' } : { source: { file, detail: `A workflow starts ${what}.` }, certainty: 'likely', onlyInCi: true })
  });
  tool({ kind: 'lint', name: 'clippy', command: `cargo clippy${all}`, program: 'cargo-clippy', result: reader('Clippy', ({ stdout }) => compiler(stdout), json) },
    'Clippy', setUp(['clippy.toml', '.clippy.toml'], 'lints.clippy', 'workspace.lints.clippy'), 'clippy');
  tool({ kind: 'format', name: 'fmt', command: `cargo fmt${workspace ? ' --all' : ''} --check`, program: 'cargo-fmt', result: reader('rustfmt', ({ stdout }) => formatter(stdout), { adds: ['--verbose'] }) },
    'rustfmt', setUp(['rustfmt.toml', '.rustfmt.toml']), 'fmt');
  tool({
    kind: 'other', name: 'mutants', command: 'cargo mutants', program: 'cargo-mutants', caution: 'It runs the tests once per planted mistake, which can take hours.',
    result: reader('cargo-mutants', ({ report }) => mutants(report), { report: 'mutants.out/outcomes.json' })
  }, 'cargo-mutants', undefined, 'mutants');
  tool({ kind: 'other', name: 'kani', command: 'cargo kani', program: 'cargo-kani', result: reader('Kani', ({ stdout }) => kani(stdout)) },
    'Kani', setUp([], 'package.metadata.kani', 'workspace.metadata.kani'), 'kani');
  if (dependencies.has('criterion')) {
    checks.push({
      kind: 'other', name: 'bench', command: 'cargo bench', source: { file, detail: 'Criterion is a dependency. It measures speed.' }, certainty: 'likely', program: 'cargo',
      caution: 'It measures, and neither passes nor fails.', inCi: inCi('bench'), result: benchmark('Criterion')
    });
  }
  for (const [name, detail] of LIBRARIES) if (dependencies.has(name)) checks.push({ kind: 'other', name, command: null, source: { file, detail }, certainty: 'guess' });

  const own = tables.get('workspace');
  const members = [...stringsIn(own?.get('members')), ...stringsIn(own?.get('exclude')).map((entry) => `!${entry}`)];
  const name = stringsIn(tables.get('package')?.get('name'))[0];
  return { ...(name ? { name } : {}), tool: 'cargo', checks, ...(own?.has('members') ? { members } : {}) };
}

export const rust: LanguageAdapter = { language: 'Rust', manifests: ['Cargo.toml'], read };
