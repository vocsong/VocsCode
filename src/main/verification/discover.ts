/**
 * Which checks a project has, found by reading it. Nothing of the project is run, installed or changed, and nothing is
 * sent: the only program started is Git, with questions it answers from the disk. Languages are in `adapters/`.
 */
import os from 'node:os';
import path from 'node:path';
import { CHECK_KINDS, type FoundCheck, type ProjectDocument, type ProjectGit, type ProjectPart, type ProjectVerification } from '../../shared/project-verification';
import { BASE_BRANCHES, gitBin } from '../git/exec';
import { runCapture } from '../runtime';
import { diskFs as fs } from '../util/disk-fs';
import { samePath } from '../util/paths';
import { ADAPTERS, RECOGNISED } from './adapters';
import type { AdapterCheck, AdapterResult, ProjectFolder } from './adapters/adapter';
import { policySchema } from './records';

/** What the user set instead of what is found here. */
export interface SavedCorrection { remote?: string; target?: string }

/** Folders looked into at most, how deep, and how large a file may be. What is beyond them is said, not hidden. */
const LIMITS = { folders: 4_000, depth: 6, file: 1024 * 1024 } as const;
/** Not the project's own work: installed, built, or made up for its tests. Folders that start with a dot are left out too. */
const NOT_ITS_OWN = new Set(['node_modules', 'bower_components', 'vendor', 'third_party', 'dist', 'build', 'out', 'target', 'coverage', 'venv', '__pycache__', 'fixtures', '__fixtures__', 'testdata']);
const POLICY = '.vstack/policy.json';
const INSTRUCTIONS = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'CONTRIBUTING.md', '.cursorrules', '.github/copilot-instructions.md'];
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'Cargo.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'go.sum', 'Gemfile.lock', 'composer.lock']);
const OTHER_CI = ['.gitlab-ci.yml', 'azure-pipelines.yml', '.circleci/config.yml', 'bitbucket-pipelines.yml', 'Jenkinsfile', '.travis.yml'];
const HOOKS = ['.husky', 'lefthook.yml', '.lefthook.yml', '.pre-commit-config.yaml'];
/** The four the engine's own starter profile knows, in its order. */
const STARTER_KINDS = ['lint', 'types', 'build', 'test'] as const;

/** A partial clone fetches what it lacks, and a repository can name a program that watches its files. Neither may happen here, whatever its settings say. */
const ask = (cwd: string, ...args: string[]) => runCapture(gitBin(), ['-c', 'core.fsmonitor=false', ...args], {
  cwd, timeoutMs: 20_000, env: { ...process.env, GIT_ALLOW_PROTOCOL: 'none', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
});
const lines = (text: string): string[] => text.split(/\r?\n/).filter(Boolean);

class Reader {
  readonly notes = new Set<string>();

  /** A link could lead out of the project, so it isn't followed. */
  async text(file: string, shown: string): Promise<string | undefined> {
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile()) { this.notes.add(`${shown} is not an ordinary file, so it was not read.`); return undefined; }
      if (stat.size > LIMITS.file) { this.notes.add(`${shown} is too large, so it was not read.`); return undefined; }
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (!isMissing(error)) this.notes.add(`${shown} could not be read.`);
      return undefined;
    }
  }

  async list(dir: string, shown: string): Promise<{ files: Set<string>; folders: string[] }> {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      if (!isMissing(error)) this.notes.add(`${shown || 'The project’s folder'} could not be read.`);
      return [];
    });
    return { files: new Set(entries.filter((entry) => entry.isFile()).map(({ name }) => name)), folders: entries.filter((entry) => entry.isDirectory()).map(({ name }) => name).sort() };
  }

  folder(dir: string, shown: string, files: ReadonlySet<string>): ProjectFolder {
    const read = (name: string) => files.has(name) ? this.text(path.join(dir, name), shown ? `${shown}/${name}` : name) : Promise.resolve(undefined);
    return { path: shown, files, read };
  }
}

const isMissing = (error: unknown): boolean => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');
const isThere = (file: string): Promise<boolean> => fs.lstat(file).then(() => true, () => false);

/** A login in an address is nobody's business, also not on the user's own screen. */
const withoutLogin = (url: string): string => url.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/i, '$1');

async function readGit(folder: string, saved: SavedCorrection, notes: Set<string>): Promise<ProjectGit | null> {
  const top = await ask(folder, 'rev-parse', '--show-toplevel');
  if (top.code !== 0) {
    if (await isThere(path.join(folder, '.git'))) notes.add('This looks like a Git repository, but Git could not read it.');
    return null;
  }
  const root = path.resolve(top.stdout.trim());
  const [listed, config, refs, current] = await Promise.all([
    ask(root, 'worktree', 'list', '--porcelain', '-z'), ask(root, 'config', '--get-regexp', '^remote\\..*\\.url$'),
    ask(root, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'), ask(root, 'symbolic-ref', '--quiet', '--short', 'HEAD')
  ]);
  if (listed.code !== 0 || refs.code !== 0) notes.add('Git could not list everything, so worktrees or branches may be missing.');
  const remotes = lines(config.stdout).flatMap((line) => {
    const [, name, url] = /^remote\.(.+)\.url (.+)$/.exec(line) ?? [];
    return name && url ? [{ name, url: withoutLogin(url) }] : [];
  }).filter(({ name }, at, all) => all.findIndex((entry) => entry.name === name) === at);
  const has = (name: string | undefined) => !!name && remotes.some((entry) => entry.name === name);
  const corrected: ProjectGit['corrected'] = {};
  if (has(saved.remote)) corrected.remote = saved.remote;
  else if (saved.remote) notes.add(`The remote you chose, ${saved.remote}, is gone.`);
  const remote = corrected.remote ?? (has('origin') ? 'origin' : remotes[0]?.name);
  const all = new Set(lines(refs.stdout));
  const refOf = (name: string) => remote && all.has(`refs/remotes/${remote}/${name}`) ? `${remote}/${name}` : all.has(`refs/heads/${name}`) ? name : undefined;
  const branches = [...new Set([...all].flatMap((ref) => ref.startsWith('refs/heads/') ? ref.slice(11) : remote && ref.startsWith(`refs/remotes/${remote}/`) ? ref.slice(`refs/remotes/${remote}/`.length) : []))].filter((name) => name !== 'HEAD').sort();
  const branch = current.code === 0 ? current.stdout.trim() : undefined;
  const standard = remote ? (await ask(root, 'symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`)).stdout.trim().slice(remote.length + 1) : '';

  // As for a bot's job, work lands on `develop` where there is one, whatever the remote calls its default.
  const candidates: [string | undefined, string][] = [
    [saved.target, 'You chose it.'], ['develop', 'There is a branch of that name.'], [standard, `It is the default branch of ${remote}.`],
    ...BASE_BRANCHES.map((name): [string, string] => [name, 'There is a branch of that name.']), [branch, 'It is the branch you are on. Nothing better was found.']
  ];
  const found = candidates.find(([name]) => name && refOf(name));
  if (saved.target && found?.[0] === saved.target) corrected.target = saved.target;
  else if (saved.target) notes.add(`The target branch you chose, ${saved.target}, is gone.`);
  return {
    root, ...(branch ? { branch } : {}), remotes, ...(remote ? { remote } : {}), branches, corrected,
    worktrees: listed.stdout.split('\0').filter((line) => line.startsWith('worktree ')).map((line) => path.resolve(line.slice(9))),
    ...(found?.[0] ? { target: { name: found[0], ref: refOf(found[0]) ?? found[0], why: found[1] } } : {})
  };
}

/** The policy counts as it is on the target branch. A broken one is an error, and never a reason to go by an easier one. */
async function readPolicy(top: string, project: ProjectGit | null): Promise<ProjectVerification['policy']> {
  const inFolder = await isThere(path.join(top, '.vstack', 'policy.json'));
  const policy = (state: ProjectVerification['policy']['state']) => ({ state, file: POLICY });
  if (!project?.target) return policy(inFolder ? 'folder-only' : 'none');
  const listed = await ask(project.root, 'ls-tree', '--full-tree', project.target.ref, '--', POLICY);
  if (listed.code !== 0) return policy('unreadable');
  const blob = /^\d+ blob ([0-9a-f]+)\t/.exec(listed.stdout)?.[1];
  if (!listed.stdout.trim()) return policy(inFolder ? 'folder-only' : 'none');
  const text = blob ? await ask(project.root, 'cat-file', 'blob', blob) : undefined;
  if (!text || text.code !== 0 || text.truncated) return policy('unreadable');
  try { return policy(policySchema.safeParse(JSON.parse(text.stdout)).success ? 'on-target' : 'broken'); } catch { return policy('broken'); }
}

interface Workflow { file: string; text: string }

async function readDocuments(reader: Reader, top: string, folder: string): Promise<{ documents: ProjectDocument[]; workflows: Workflow[] }> {
  const documents: ProjectDocument[] = [];
  const workflows: Workflow[] = [];
  const places = samePath(top, folder) ? [top] : [top, folder];
  for (const place of places) {
    // Named from the Git root, since that may lie above the opened folder.
    const shown = (file: string) => [...path.relative(top, place).split(path.sep).filter(Boolean), file].join('/');
    for (const file of INSTRUCTIONS) if (await isThere(path.join(place, file))) documents.push({ kind: 'instructions', file: shown(file) });
    for (const file of [...(await reader.list(place, '')).files].filter((name) => LOCKFILES.has(name)).sort()) documents.push({ kind: 'lockfile', file: shown(file) });
  }
  const folderOfCi = '.github/workflows';
  for (const name of [...(await reader.list(path.join(top, folderOfCi), folderOfCi)).files].filter((file) => /\.ya?ml$/.test(file)).sort()) {
    const text = (await reader.text(path.join(top, folderOfCi, name), `${folderOfCi}/${name}`))?.replace(/^\s*#.*$/gm, '');
    if (text === undefined) continue;
    const title = /^name:\s*["']?(.+?)["']?\s*$/m.exec(text)?.[1];
    documents.push({ kind: 'ci', file: `${folderOfCi}/${name}`, detail: [title, /\bpull_request\b/.test(text) && 'for pull requests'].filter(Boolean).join(' · ') });
    workflows.push({ file: `${folderOfCi}/${name}`, text });
  }
  for (const file of OTHER_CI) if (await isThere(path.join(top, file))) documents.push({ kind: 'ci', file });
  for (const file of HOOKS) if (await isThere(path.join(top, file))) documents.push({ kind: 'hooks', file });
  return { documents, workflows };
}

/** A workspace pattern such as `packages/*`, as a test for a folder's path. */
function pattern(glob: string): RegExp {
  const parts = glob.replace(/^!/, '').replace(/^\.\//, '').replace(/\/+$/, '').split('/');
  const body = parts.map((part) => part === '**' ? '(?:[^/]+/)*' : `${part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}/`).join('');
  return new RegExp(`^${body}$`);
}
function isMember(globs: readonly string[], folder: string): boolean {
  let member = false;
  for (const glob of globs) if (pattern(glob).test(`${folder}/`)) member = !glob.startsWith('!');
  return member;
}

type Found = FoundCheck & Pick<AdapterCheck, 'inCi' | 'onlyInCi'> & { language: string };

/** Says which programs are not on this computer, by looking for their files. Links inside the project aren't followed. */
class Programs {
  private readonly known = new Map<string, Promise<boolean>>();
  private readonly endings = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  private readonly onPath = [...(process.env.PATH ?? '').split(path.delimiter), path.join(os.homedir(), '.cargo', 'bin')].filter((dir) => path.isAbsolute(dir));

  constructor(private readonly reader: Reader) {}

  /** `dirs`: the folder of the check and those above it. */
  async has(program: string, dirs: readonly string[]): Promise<boolean> {
    for (const dir of dirs) if (await this.once(`${dir}\0${program}`, () => this.inEnvironment(program, dir))) return true;
    return this.once(program, async () => (await Promise.all(this.onPath.flatMap((dir) => this.endings.map((ending) => fs.stat(path.join(dir, program + ending)).then((stat) => stat.isFile(), () => false))))).includes(true));
  }

  private once(key: string, look: () => Promise<boolean>): Promise<boolean> {
    const known = this.known.get(key) ?? look();
    this.known.set(key, known);
    return known;
  }

  private async inEnvironment(program: string, dir: string): Promise<boolean> {
    const { folders } = await this.reader.list(dir, '');
    for (const name of ['.venv', 'venv'].filter((entry) => folders.includes(entry))) {
      const inside = (await this.reader.list(path.join(dir, name), name)).folders;
      for (const bin of ['Scripts', 'bin'].filter((entry) => inside.includes(entry))) {
        const { files } = await this.reader.list(path.join(dir, name, bin), name);
        if (this.endings.some((ending) => files.has(program + ending))) return true;
      }
    }
    return false;
  }
}

async function readParts(reader: Reader, top: string, folder: string): Promise<{ parts: ProjectPart[]; checks: Found[] }> {
  const parts: ProjectPart[] = [];
  const checks: Found[] = [];
  const programs = new Programs(reader);
  const workspaces: { folder: string; language: string; members: string[] }[] = [];
  const outer: ProjectFolder[] = [];
  for (let dir = folder; !samePath(dir, top) && path.dirname(dir) !== dir;) {
    dir = path.dirname(dir);
    outer.push(reader.folder(dir, path.relative(folder, dir).split(path.sep).join('/'), (await reader.list(dir, 'A folder above this one')).files));
  }
  const waiting: { shown: string; depth: number; above: ProjectFolder[] }[] = [{ shown: '', depth: 0, above: outer }];
  let seen = 0;
  for (let next = waiting.shift(); next; next = waiting.shift()) {
    const { shown, depth, above } = next;
    if (seen++ >= LIMITS.folders) { reader.notes.add(`Only the first ${LIMITS.folders} folders were looked into. Parts further down may be missing.`); break; }
    const dir = path.join(folder, shown);
    const { files, folders } = await reader.list(dir, shown);
    // Another repository inside this one, such as a submodule, is a project of its own.
    if (shown && (files.has('.git') || folders.includes('.git'))) { reader.notes.add(`${shown} is a repository of its own, so it was left out.`); continue; }
    const here = reader.folder(dir, shown, files);
    for (const adapter of ADAPTERS) {
      const manifest = adapter.manifests.find((name) => files.has(name));
      if (!manifest) continue;
      const result: AdapterResult = await adapter.read(here, above);
      for (const note of result.notes ?? []) reader.notes.add(shown ? `${shown}/${note}` : note);
      const over = workspaces.filter((entry) => entry.language === adapter.language && (!entry.folder || shown.startsWith(`${entry.folder}/`)));
      const unlisted = over.length > 0 && !over.some((entry) => isMember(entry.members, entry.folder ? shown.slice(entry.folder.length + 1) : shown));
      if (result.members) workspaces.push({ folder: shown, language: adapter.language, members: result.members });
      parts.push({ folder: shown, language: adapter.language, manifest, ...(result.name ? { name: result.name } : {}), ...(result.tool ? { tool: result.tool } : {}), ...(unlisted ? { unlisted } : {}) });
      for (const { name, program, result: _reader, ...check } of result.checks) {
        // A tool set up in a part is usually started from above it.
        const startedAbove = check.certainty === 'guess' && check.kind !== 'other' && checks.some((entry) => entry.language === adapter.language && entry.kind === check.kind && entry.command && (!entry.folder || shown.startsWith(`${entry.folder}/`)));
        if (startedAbove || check.onlyInCi && shown) continue;
        const missing = program && !await programs.has(program, [here, ...above].map((entry) => path.join(folder, entry.path)));
        const caution = [check.caution, missing && `${program} was not found on this computer, neither on the PATH nor in the project’s .venv. The app installs nothing.`].filter(Boolean).join(' ');
        checks.push({ ...check, id: `${shown}:${adapter.language}:${name}`, folder: shown, ci: [], language: adapter.language, ...(caution ? { caution } : {}) });
      }
    }
    for (const { language, manifests } of RECOGNISED) {
      const manifest = manifests.find((name) => files.has(name));
      if (manifest) parts.push({ folder: shown, language, manifest, unsupported: true });
    }
    const inside = folders.filter((name) => !name.startsWith('.') && !NOT_ITS_OWN.has(name));
    if (depth < LIMITS.depth) waiting.push(...inside.map((name) => ({ shown: shown ? `${shown}/${name}` : name, depth: depth + 1, above: [here, ...above] })));
    else if (inside.length) reader.notes.add(`Folders more than ${LIMITS.depth} levels down were not looked into.`);
  }
  return { parts, checks };
}

/** One of each kind to begin with, from the top of the project, or else from each of its parts. */
function starterOf(checks: readonly FoundCheck[], languageOf: ReadonlyMap<string, string>): string[] {
  const usable = checks.filter(({ command, caution }) => command && !caution);
  const languages = [...new Set(usable.map(({ id }) => languageOf.get(id)))];
  return STARTER_KINDS.flatMap((kind) => languages.flatMap((language) => {
    const ofKind = usable.filter((check) => check.kind === kind && languageOf.get(check.id) === language);
    const places = ofKind.some(({ folder }) => !folder) ? [''] : [...new Set(ofKind.map(({ folder }) => folder))];
    // The shortest is the general one: `test` before `test:unit`.
    return places.flatMap((place) => ofKind.filter(({ folder }) => folder === place).sort((a, b) => Number(b.certainty === 'sure') - Number(a.certainty === 'sure') || (a.command?.length ?? 0) - (b.command?.length ?? 0))[0]?.id ?? []);
  }));
}

export async function discoverProject(folder: string, saved: SavedCorrection = {}): Promise<ProjectVerification> {
  const reader = new Reader();
  const project = await readGit(folder, saved, reader.notes);
  const top = project?.root ?? folder;
  const [policy, { documents, workflows }, { parts, checks: found }] = await Promise.all([readPolicy(top, project), readDocuments(reader, top, folder), readParts(reader, top, folder)]);
  const checks = found.flatMap(({ inCi, onlyInCi, language: _language, ...check }): FoundCheck[] => {
    // A workflow's command could be about any part, so only those of the top are matched.
    const ci = inCi && !check.folder && samePath(top, folder) ? workflows.filter(({ text }) => inCi.test(text)).map(({ file }) => file) : [];
    return onlyInCi && !ci.length ? [] : [{ ...check, ci, ...(onlyInCi && ci[0] ? { source: { ...check.source, file: ci[0] } } : {}) }];
  }).sort((a, b) => a.folder.localeCompare(b.folder) || CHECK_KINDS.indexOf(a.kind) - CHECK_KINDS.indexOf(b.kind));
  return {
    folder, git: project, parts, checks, documents, policy, notes: [...reader.notes], at: Date.now(),
    starter: policy.state === 'none' || policy.state === 'folder-only' ? starterOf(checks, new Map(found.map(({ id, language }) => [id, language]))) : null
  };
}
