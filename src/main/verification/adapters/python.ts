/** Python: tools with settings in the project, or among what it depends on. */
import { z } from 'zod';
import type { CheckKind } from '../../../shared/project-verification';
import type { AdapterCheck, AdapterResult, LanguageAdapter, ProjectFolder } from './adapter';
import { hasTable, iniSections, inWorkflow, readToml, stringsIn, type Tables } from './config-text';
import { benchmark, failed, junit, linesOf, many, passed, reader, unknown, type RecordedResult, type ResultReader } from './results';

function ruffCheck(stdout: string, stderr: string): RecordedResult {
  const found = z.array(z.looseObject({ filename: z.string() })).parse(JSON.parse(stdout)).length;
  if (found) return failed(`${many(found, 'problem')} found.`);
  // An empty list is also what it gives when there was nothing to look at.
  const files = Number(/^(?:\[[^\]\n]*\])+ Checked (\d{1,9}) files? in: /m.exec(stderr)?.[1] ?? 0);
  return files ? passed(`${many(files, 'file')} checked, no problems.`) : unknown('It does not say that it looked at any file.');
}

function ruffFormat(stdout: string): RecordedResult {
  const last = linesOf(stdout).filter(Boolean).at(-1) ?? '';
  const differs = Number(/^(\d{1,9}) files? would be reformatted/.exec(last)?.[1] ?? 0);
  if (differs) return failed(`${many(differs, 'file')} not formatted.`);
  const files = Number(/^(\d{1,9}) files? already formatted$/.exec(last)?.[1] ?? 0);
  return files ? passed(`${many(files, 'file')} formatted.`) : unknown('It does not say that it looked at any file.');
}

function mypy(stdout: string): RecordedResult {
  const last = linesOf(stdout).filter(Boolean).at(-1) ?? '';
  const errors = Number(/^Found (\d{1,9}) errors? in \d+ files? \(/.exec(last)?.[1] ?? 0);
  if (errors) return failed(`${many(errors, 'error')} found.`);
  const files = Number(/^Success: no issues found in (\d{1,9}) source files?$/.exec(last)?.[1] ?? 0);
  return files ? passed(`${many(files, 'file')} checked, no errors.`) : unknown('It does not say that it looked at any file.');
}

const number = z.number().int().nonnegative();
const pyrightReport = z.looseObject({ summary: z.looseObject({ filesAnalyzed: number, errorCount: number }) });
function pyright(stdout: string): RecordedResult {
  const { filesAnalyzed: files, errorCount: errors } = pyrightReport.parse(JSON.parse(stdout)).summary;
  if (errors) return failed(`${many(errors, 'error')} found.`);
  return files ? passed(`${many(files, 'file')} checked, no errors.`) : unknown('It looked at no file.');
}

const mutmutReport = z.looseObject({ killed: number, survived: number, total: number, no_tests: number, skipped: number });
function mutmut(report: string | undefined): RecordedResult {
  const { killed, survived, total, no_tests: untested, skipped } = mutmutReport.parse(JSON.parse(report ?? ''));
  if (survived + untested) return failed(`The tests miss ${many(survived + untested, 'planted mistake')}.`);
  if (!killed) return unknown('It tried no planted mistake.');
  return killed + skipped === total ? passed(`The tests caught ${many(killed, 'planted mistake')}.`) : unknown('Some planted mistakes have no clear result.');
}

function crosshair(stdout: string): RecordedResult {
  const found = linesOf(stdout).filter((line) => /:\d+: error: /.test(line)).length;
  return found ? failed(`${many(found, 'counterexample')} found.`) : unknown('It says nothing when it finds nothing, so what it looked at is unknown.');
}

interface Tool {
  kind: CheckKind;
  name: string;
  what: string;
  /** The name of its package, and of the program. */
  program: string;
  package?: string;
  command: string | null;
  /** How a workflow starts it, if not by its command alone. */
  pattern?: string;
  table?: string;
  files?: readonly string[];
  /** Sections of older settings files. */
  ini?: Readonly<Record<string, string>>;
  /** Not every project with this tool uses this part of it. */
  asked?: true;
  caution?: string;
  result: ResultReader;
}

const TOOLS: readonly Tool[] = [
  {
    kind: 'test', name: 'pytest', what: 'pytest', program: 'pytest', command: 'pytest', table: 'tool.pytest', files: ['pytest.ini', '.pytest.ini', 'conftest.py'], ini: { 'setup.cfg': 'tool:pytest', 'tox.ini': 'pytest' },
    result: reader('pytest', ({ report }) => junit(report), { adds: ['--junitxml={report}'] })
  },
  {
    kind: 'lint', name: 'ruff', what: 'Ruff', program: 'ruff', command: 'ruff check', table: 'tool.ruff', files: ['ruff.toml', '.ruff.toml'],
    result: reader('Ruff', ({ stdout, stderr }) => ruffCheck(stdout, stderr), { adds: ['--output-format', 'json', '--verbose'] })
  },
  { kind: 'format', name: 'ruff format', what: 'Ruff’s formatter', program: 'ruff', command: 'ruff format --check', pattern: 'ruff format', table: 'tool.ruff.format', asked: true, result: reader('Ruff', ({ stdout }) => ruffFormat(stdout)) },
  { kind: 'types', name: 'mypy', what: 'mypy', program: 'mypy', command: 'mypy', table: 'tool.mypy', files: ['mypy.ini', '.mypy.ini'], ini: { 'setup.cfg': 'mypy' }, result: reader('mypy', ({ stdout }) => mypy(stdout)) },
  { kind: 'types', name: 'pyright', what: 'Pyright', program: 'pyright', command: 'pyright', table: 'tool.pyright', files: ['pyrightconfig.json'], result: reader('Pyright', ({ stdout }) => pyright(stdout), { adds: ['--outputjson'] }) },
  {
    kind: 'other', name: 'mutmut', what: 'mutmut', program: 'mutmut', command: 'mutmut run', table: 'tool.mutmut', ini: { 'setup.cfg': 'mutmut' }, caution: 'It runs the tests once per planted mistake, which can take hours.',
    // Written by `mutmut export-cicd-stats` after the run.
    result: reader('mutmut', ({ report }) => mutmut(report), { report: 'mutants/mutmut-cicd-stats.json' })
  },
  { kind: 'other', name: 'crosshair', what: 'CrossHair', program: 'crosshair', package: 'crosshair-tool', command: null, pattern: 'crosshair check', result: reader('CrossHair', ({ stdout }) => crosshair(stdout)) },
  { kind: 'other', name: 'pyperf', what: 'pyperf', program: 'pyperf', command: null, caution: 'It measures, and neither passes nor fails.', result: benchmark('pyperf') }
];

/** With `uv run` alone, uv would first install what is missing. */
const RUNNERS: readonly [file: string, tool: string, prefix: string][] = [['uv.lock', 'uv', 'uv run --no-sync '], ['poetry.lock', 'poetry', 'poetry run '], ['Pipfile.lock', 'pipenv', 'pipenv run ']];

const packageName = (text: string): string => (/^\s*([A-Za-z0-9][\w.-]*)/.exec(text)?.[1] ?? '').toLowerCase().replace(/[-_.]+/g, '-');

/** What it depends on, with the file that says so. */
async function dependenciesOf(folder: ProjectFolder, pyproject: Tables | undefined): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const add = (names: Iterable<string>, file: string) => { for (const name of names) if (!found.has(packageName(name))) found.set(packageName(name), file); };
  for (const [name, keys] of pyproject ?? []) {
    if (name === 'project') add(stringsIn(keys.get('dependencies')), 'pyproject.toml');
    else if (/^(?:project\.optional-dependencies|dependency-groups|tool\.pdm\.dev-dependencies)$/.test(name)) for (const raw of keys.values()) add(stringsIn(raw), 'pyproject.toml');
    else if (name === 'tool.uv') add(stringsIn(keys.get('dev-dependencies')), 'pyproject.toml');
    else if (/^tool\.poetry\.(?:group\.[^.]+\.)?(?:dev-)?dependencies$/.test(name)) add(keys.keys(), 'pyproject.toml');
  }
  for (const file of [...folder.files].filter((name) => /requirements[\w.-]*\.txt$/.test(name)).sort().slice(0, 20)) add((await folder.read(file) ?? '').split(/\r?\n/).filter((line) => !/^\s*(?:#|-)/.test(line)), file);
  if (folder.files.has('Pipfile')) {
    const pipfile = readToml(await folder.read('Pipfile') ?? '');
    for (const table of ['packages', 'dev-packages']) add(pipfile?.get(table)?.keys() ?? [], 'Pipfile');
  }
  return found;
}

async function read(folder: ProjectFolder, above: readonly ProjectFolder[]): Promise<AdapterResult> {
  const text = await folder.read('pyproject.toml');
  const pyproject = text === undefined ? undefined : readToml(text);
  const notes = text !== undefined && !pyproject ? ['pyproject.toml is not valid, so what it sets up is unknown.'] : [];
  const sections = new Map<string, Set<string>>();
  for (const file of ['setup.cfg', 'tox.ini']) sections.set(file, iniSections(await folder.read(file)));
  const dependencies = await dependenciesOf(folder, pyproject);
  const runner = [folder, ...above].map(({ files }) => RUNNERS.find(([file]) => files.has(file))).find(Boolean);

  const checks = TOOLS.flatMap(({ kind, name, what, program, package: packaged = program, command, pattern = command ?? program, table, files = [], ini = {}, asked, caution, result }): AdapterCheck => {
    const settings = files.find((file) => folder.files.has(file)) ?? (table && hasTable(pyproject, table) ? 'pyproject.toml' : undefined) ?? Object.entries(ini).find(([file, section]) => sections.get(file)?.has(section))?.[0];
    const listed = asked ? undefined : dependencies.get(packaged);
    const common = { kind, name, command: command && `${runner?.[2] ?? ''}${command}`, program, inCi: inWorkflow(pattern.replace(/ /g, '[ \\t]+')), ...(caution ? { caution } : {}), result };
    if (!settings && !listed) return { ...common, source: { file: 'the workflows', detail: `A workflow starts ${what}.` }, certainty: 'likely', onlyInCi: true };
    return {
      ...common, source: { file: settings ?? listed ?? '', detail: settings ? `${what} is set up here.` : `${what} is a dependency.` },
      certainty: !command ? 'guess' : settings && (listed || asked) ? 'sure' : 'likely'
    };
  });
  const hypothesis = dependencies.get('hypothesis');
  if (hypothesis) checks.push({ kind: 'other', name: 'hypothesis', command: null, source: { file: hypothesis, detail: 'Hypothesis is a dependency. It tries many made-up inputs as part of the tests, and proves nothing about the rest.' }, certainty: 'guess' });
  const title = stringsIn(pyproject?.get('project')?.get('name') ?? pyproject?.get('tool.poetry')?.get('name'))[0];
  const members = stringsIn(pyproject?.get('tool.uv.workspace')?.get('members'));
  return { ...(title ? { name: title } : {}), ...(runner ? { tool: runner[1] } : {}), checks, ...(members.length ? { members: [...members, ...stringsIn(pyproject?.get('tool.uv.workspace')?.get('exclude')).map((entry) => `!${entry}`)] } : {}), notes };
}

export const python: LanguageAdapter = { language: 'Python', manifests: ['pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'Pipfile', 'pytest.ini', 'tox.ini'], read };
