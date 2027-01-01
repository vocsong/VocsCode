/**
 * N22: a tool that is missing, or that checks nothing, is never a pass. First what the adapters find in Python and Rust
 * projects, on real folders; then what recorded output means. Which samples are real is in `fixtures/language-checks/README.md`.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import recorded from './fixtures/language-checks/recorded.json';
import type { ProjectFolder } from '../src/main/verification/adapters/adapter';
import { readToml } from '../src/main/verification/adapters/config-text';
import { python } from '../src/main/verification/adapters/python';
import type { RecordedRun } from '../src/main/verification/adapters/results';
import { rust } from '../src/main/verification/adapters/rust';
import { discoverProject } from '../src/main/verification/discover';

const folder = (files: Record<string, string>): ProjectFolder => ({ path: '', files: new Set(Object.keys(files)), read: async (name) => files[name] });
const PYTHON = {
  'pyproject.toml': '[project]\nname = "shop"\ndependencies = ["mypy>=1", "pyright", "pytest", "crosshair-tool", "pyperf"]\n[tool.ruff.format]\n[tool.mutmut]\n'
};
const RUST = { 'Cargo.toml': '[package]\nname = "shop"\n[lints.clippy]\nall = "warn"\n[package.metadata.kani]\n[dev-dependencies]\ncriterion = "0.5"\n', 'rustfmt.toml': '' };

/** What the check of that name makes of a run. */
async function verdict(check: string, run: Partial<RecordedRun>) {
  const found = [...(await python.read(folder(PYTHON), [])).checks, ...(await rust.read(folder(RUST), [])).checks].find(({ name }) => name === check);
  if (!found?.result) throw new Error(`No reader for ${check}.`);
  return found.result.read({ exitCode: 0, stdout: '', stderr: '', ...run });
}
const real = (check: string, sample: keyof typeof recorded, over: Partial<RecordedRun> = {}) => verdict(check, { ...recorded[sample], ...over });
const { stdout: cargoTest, stderr: cargoStderr } = recorded['cargo-test-mixed'];
const { stdout: cargoCheck } = recorded['cargo-check-good'];
const pytest = recorded['pytest-good'].report;

describe('recorded output of real tools', () => {
  it('is a pass only where something was checked', async () => {
    expect(await real('pytest', 'pytest-good')).toMatchObject({ result: 'passed', tests: { expected: 1, run: 1, skipped: 0, failed: 0 } });
    expect(await real('test', 'cargo-test-mixed')).toMatchObject({ result: 'passed', tests: { expected: 3, run: 2, skipped: 1, failed: 0 } });
    for (const [check, sample] of [['ruff', 'ruff-good'], ['ruff format', 'format-good'], ['check', 'cargo-check-good'], ['clippy', 'clippy-good'], ['fmt', 'fmt-good']] as const) expect(await real(check, sample), sample).toMatchObject({ result: 'passed' });
  });

  it('is a failure where the tool found something', async () => {
    expect(await real('pytest', 'pytest-mixed')).toMatchObject({ result: 'failed', tests: { expected: 3, run: 2, skipped: 1, failed: 1 } });
    expect(await real('test', 'cargo-test-failed')).toMatchObject({ result: 'failed', tests: { failed: 1 } });
    for (const [check, sample] of [['ruff', 'ruff-dirty'], ['ruff format', 'format-dirty'], ['check', 'cargo-check-broken'], ['clippy', 'clippy-denied'], ['fmt', 'fmt-dirty']] as const) expect(await real(check, sample), sample).toMatchObject({ result: 'failed' });
  });

  it.each([
    ['pytest', 'pytest-empty', 'no tests'], ['pytest', 'pytest-skipped', 'skipped'], ['test', 'cargo-test-empty', 'no tests'], ['test', 'cargo-test-broken', 'may not have compiled'],
    ['ruff', 'ruff-empty', 'any file'], ['ruff format', 'format-empty', 'any file'],
    ['mypy', 'mypy-missing', 'not installed'], ['mutants', 'mutants-missing', 'not installed'], ['kani', 'kani-missing', 'not installed']
  ] as const)('is unknown when empty, skipped or without its tool: %s, %s', async (check, sample, why) => {
    expect(await real(check, sample)).toMatchObject({ result: 'unknown', why: expect.stringContaining(why) });
    expect(await real(check, sample, { exitCode: 0 })).toMatchObject({ result: 'unknown' });
  });

  it.each([
    ['cut off in the middle', 'pytest', { report: pytest.slice(0, -30) }],
    ['a test less than it says', 'pytest', { report: pytest.replace(/<testcase[^>]*>/, '') }],
    ['no counts', 'pytest', { report: pytest.replace(' tests="1"', '') }],
    ['entities of its own', 'pytest', { report: `<!DOCTYPE x [<!ENTITY a "b">]>${pytest}` }],
    ['its report only inside a comment', 'pytest', { report: `<!-- ${pytest} -->` }],
    ['no report at all', 'pytest', { report: undefined }],
    ['an error code although all is well', 'pytest', { report: pytest, exitCode: 3 }],
    ['a run that was stopped', 'pytest', { report: pytest, exitCode: null }],
    ['more than the app reads', 'pytest', { report: pytest, stdout: 'x'.repeat(9 * 1024 * 1024) }],
    ['the last block cut off', 'test', { stdout: cargoTest.slice(0, cargoTest.lastIndexOf('test result')), stderr: cargoStderr }],
    ['a test program that never reported', 'test', { stdout: cargoTest.slice(0, cargoTest.lastIndexOf('running')), stderr: cargoStderr }],
    ['a result nothing announced', 'test', { stdout: 'test result: ok. 9 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n' }],
    ['other counts than announced', 'test', { stdout: cargoTest.replace('1 passed', '7 passed') }],
    ['every test filtered out', 'test', { stdout: 'running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 4 filtered out; finished in 0.00s\n' }],
    ['no last line', 'check', { stdout: cargoCheck.slice(0, cargoCheck.indexOf('\n')) }],
    ['a line that is no JSON', 'check', { stdout: `{"reason":\n${cargoCheck}` }],
    ['only other people’s packages', 'check', { stdout: cargoCheck.replace('path+file', 'registry+https') }],
    ['a broken list', 'ruff', { stdout: '[{', stderr: recorded['ruff-good'].stderr }],
    ['another shape', 'ruff', { stdout: '{}', stderr: recorded['ruff-good'].stderr }]
  ] as const)('is unknown when damaged: %s (%s)', async (_, check, run) => {
    expect(await verdict(check, run)).toMatchObject({ result: 'unknown' });
  });

  it('says so when a run was stopped, whatever its report holds', async () => {
    for (const sample of ['pytest-good', 'pytest-mixed'] as const) expect(await real('pytest', sample, { exitCode: null })).toMatchObject({ result: 'unknown', why: 'pytest did not finish.' });
  });
});

/** Written from the tools' documentation and source: none of them was run. */
describe('samples of tools that were not tried', () => {
  const pyright = (filesAnalyzed: number, errorCount: number) => ({ exitCode: errorCount ? 1 : 0, stdout: JSON.stringify({ version: '1.1.400', generalDiagnostics: [], summary: { filesAnalyzed, errorCount, warningCount: 0 } }) });
  const mutmut = (over: object) => ({ report: JSON.stringify({ killed: 4, survived: 0, total: 4, no_tests: 0, skipped: 0, suspicious: 0, timeout: 0, ...over }) });
  const mutants = (over: object, exitCode = 0) => ({ exitCode, report: JSON.stringify({ outcomes: [], total_mutants: 5, missed: 0, caught: 4, timeout: 0, unviable: 1, end_time: '2027-01-01T00:00:00Z', ...over }) });
  const kani = (good: number, bad: number) => ({ exitCode: bad ? 1 : 0, stdout: `Manual Harness Summary:\nComplete - ${good} successfully verified harnesses, ${bad} failures, ${good + bad} total.\n` });
  it.each([
    ['mypy', 'passed', { stdout: 'Success: no issues found in 3 source files\n' }],
    ['mypy', 'failed', { exitCode: 1, stdout: 'a.py:1: error: No\nFound 1 error in 1 file (checked 3 source files)\n' }],
    ['mypy', 'failed', { exitCode: 2, stdout: 'a.py:1: error: invalid syntax\nFound 1 error in 1 file (errors prevented further checking)\n' }],
    ['mypy', 'unknown', { stdout: '' }],
    ['mypy', 'unknown', { stdout: 'Success: no issues found in 0 source files\n' }],
    ['pyright', 'passed', pyright(3, 0)], ['pyright', 'failed', pyright(3, 2)], ['pyright', 'unknown', pyright(0, 0)], ['pyright', 'unknown', { stdout: '{"summary":' }],
    ['mutmut', 'passed', mutmut({})], ['mutmut', 'failed', mutmut({ killed: 3, survived: 1 })], ['mutmut', 'failed', mutmut({ killed: 3, no_tests: 1 })],
    ['mutmut', 'unknown', mutmut({ killed: 3, timeout: 1 })], ['mutmut', 'unknown', mutmut({ killed: 0, total: 0 })], ['mutmut', 'unknown', {}],
    ['mutants', 'passed', mutants({})], ['mutants', 'failed', mutants({ caught: 3, missed: 1 }, 2)], ['mutants', 'unknown', mutants({ caught: 3, timeout: 1 }, 3)],
    ['mutants', 'unknown', mutants({ end_time: null })], ['mutants', 'unknown', mutants({ caught: 3 })], ['mutants', 'unknown', mutants({ total_mutants: 0, caught: 0, unviable: 0 })], ['mutants', 'unknown', {}],
    ['kani', 'passed', kani(2, 0)], ['kani', 'failed', kani(1, 1)], ['kani', 'unknown', kani(0, 0)],
    ['kani', 'unknown', { stdout: 'No proof harnesses (functions with #[kani::proof]) were found to verify.\n' }], ['kani', 'unknown', {}],
    ['crosshair', 'failed', { exitCode: 1, stdout: 'a.py:4: error: false when calling f(x = 0)\n' }], ['crosshair', 'unknown', {}],
    ['pyperf', 'unknown', {}], ['bench', 'unknown', { stdout: 'time: [1.0 ns 1.1 ns 1.2 ns]' }]
  ] as const)('%s: %s', async (check, result, run) => {
    expect(await verdict(check, run)).toMatchObject({ result });
  });
});

describe('what a project has', () => {
  let root: string;
  let bin: string;
  const save = (file: string, text = '') => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  const program = (dir: string, name: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, process.platform === 'win32' ? `${name}.exe` : name), '');
  };
  const WORKFLOW = '.github/workflows/ci.yml';
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'vocs-languages-')));
    bin = path.join(root, '.tools');
    // Git stays reachable; the tools are only the made-up ones.
    vi.stubEnv('PATH', [bin, ...(process.env.PATH ?? '').split(path.delimiter).filter((dir) => /git/i.test(dir) || dir === '/usr/bin')].join(path.delimiter));
    vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', root);
    expect(homedir()).toBe(root);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const seen = async () => (await discoverProject(root)).checks.map(({ kind, command, certainty, source }) => [kind, command, certainty, source.file]);

  it('finds the checks of a Python project in its settings, dependencies and workflows', async () => {
    save('pyproject.toml', `# [tool.pyright]
[project]
name = "shop"
dependencies = [
  "requests", # "mutmut"
  "pytest>=8 ; python_version > '3'",
]
[project.optional-dependencies]
dev = ["Hypothesis[cli]", "crosshair_tool"]
[tool.pytest.ini_options]
addopts = """
[tool.mutmut]
"""
[tool.ruff]
line-length = 100
`);
    save('uv.lock');
    save(WORKFLOW, 'jobs:\n  a:\n    steps:\n      - run: pip install pyright\n      - name: mutmut run\n      - run: uv run mypy src\n      - run: uv run pytest -q\n');
    expect(await seen()).toEqual([
      ['types', 'uv run --no-sync mypy', 'likely', WORKFLOW], ['lint', 'uv run --no-sync ruff check', 'likely', 'pyproject.toml'], ['test', 'uv run --no-sync pytest', 'sure', 'pyproject.toml'],
      ['other', null, 'guess', 'pyproject.toml'], ['other', null, 'guess', 'pyproject.toml']
    ]);
    const { checks, parts } = await discoverProject(root);
    expect(parts).toMatchObject([{ folder: '', name: 'shop', language: 'Python', tool: 'uv' }]);
    expect(checks.find(({ kind }) => kind === 'test')?.ci).toEqual([WORKFLOW]);
    expect(checks.every((check) => !('result' in check) && !('program' in check)), 'the view gets only what it can show').toBe(true);
  });

  it('reads older Python settings too', async () => {
    save('setup.cfg', '[metadata]\n[tool:pytest]\n[mypy]\n');
    save('requirements-dev.txt', '# ruff\n-r other.txt\nmutmut==3.0\nRuff\n');
    expect(await seen()).toEqual([
      ['types', 'mypy', 'likely', 'setup.cfg'], ['lint', 'ruff check', 'likely', 'requirements-dev.txt'], ['test', 'pytest', 'likely', 'setup.cfg'], ['other', 'mutmut run', 'likely', 'requirements-dev.txt']
    ]);
  });

  it('finds the checks of a Rust workspace and its parts', async () => {
    save('Cargo.toml', '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/old"]\n[workspace.lints.clippy]\nall = "warn"\n');
    save('crates/api/Cargo.toml', '[package]\nname = "api"\n[dev-dependencies.proptest]\nversion = "1"\n[dev-dependencies]\ncriterion = "0.5"\n[target.\'cfg(loom)\'.dependencies]\nloom = "0.7"\n');
    save('crates/old/Cargo.toml', '[package]\nname = "old"\n');
    save(WORKFLOW, 'steps:\n  - run: cargo fmt --all -- --check\n  - run: cargo +stable test --workspace\n  - run: cargo install cargo-mutants\n');
    const { checks, parts, starter } = await discoverProject(root);
    const at = (where: string) => checks.filter((check) => check.folder === where).map(({ kind, command, certainty }) => [kind, command, certainty]);
    expect(at('')).toEqual([['types', 'cargo check --workspace', 'likely'], ['lint', 'cargo clippy --workspace', 'sure'], ['format', 'cargo fmt --all --check', 'likely'], ['test', 'cargo test --workspace', 'likely']]);
    expect(at('crates/api')).toEqual([['types', 'cargo check', 'likely'], ['test', 'cargo test', 'likely'], ['other', 'cargo bench', 'likely'], ['other', null, 'guess'], ['other', null, 'guess']]);
    expect(checks.find(({ command }) => command === 'cargo test --workspace')?.ci).toEqual([WORKFLOW]);
    expect(parts.map(({ folder: where, name, unlisted }) => [where, name, unlisted])).toEqual([['', undefined, undefined], ['crates/api', 'api', undefined], ['crates/old', 'old', true]]);
    expect(starter, 'nothing here can start without Cargo').toEqual([]);
  });

  it('says in plain words which tool is missing, and suggests only what can start', async () => {
    save('package.json', JSON.stringify({ scripts: { test: 'vitest run' } }));
    save('pyproject.toml', '[tool.pytest.ini_options]\n[tool.ruff]\n[tool.mypy]\n');
    save('Cargo.toml', '[package]\nname = "x"\n');
    program(path.join(root, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin'), 'pytest');
    program(bin, 'ruff');
    program(path.join(root, '.cargo', 'bin'), 'cargo');
    const { checks, starter } = await discoverProject(root);
    expect(checks.filter(({ caution }) => caution).map(({ command, caution }) => [command, caution])).toEqual([['mypy', expect.stringMatching(/^mypy was not found on this computer.*installs nothing\.$/)]]);
    expect(starter?.map((id) => checks.find((check) => check.id === id)?.command), 'each language has its own').toEqual(['ruff check', 'cargo check', 'cargo test', 'pytest', 'npm run test']);
  });

  it('says what it can’t read, and isn’t kept busy by a made-up file', async () => {
    save('Cargo.toml', '[package\nname = "x"');
    save('pyproject.toml', '[tool.pytest.ini_options]\nx = [1, 2\n');
    const { checks, notes } = await discoverProject(root);
    expect(checks).toEqual([]);
    expect(notes).toEqual(expect.arrayContaining(['Cargo.toml is not valid, so its checks are unknown.', 'pyproject.toml is not valid, so what it sets up is unknown.']));
    const million = 1_000_000;
    const started = performance.now();
    for (const text of ['['.repeat(million), `x = ${'['.repeat(million)}`, `x = "${'\\"'.repeat(million / 2)}`, `x = """${'""a'.repeat(million / 3)}`, `[${'a.'.repeat(million / 4)}a]\n${'a=1\n'.repeat(million / 8)}`, ' '.repeat(million)]) readToml(text);
    for (const report of ['<'.repeat(million), `<testsuites${' '.repeat(million)}`, `<testsuites${' a="b"'.repeat(million / 6)}`, '<!--'.repeat(million / 4), '<testsuites>'.repeat(million / 12)]) expect(await verdict('pytest', { report })).toMatchObject({ result: 'unknown' });
    expect(performance.now() - started).toBeLessThan(10_000);
  });
});
