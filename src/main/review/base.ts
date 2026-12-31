/**
 * Whether a review still counts once its target branch has moved. Works on Git's objects alone, and whatever it can't
 * tell for sure means the review is done again.
 */
import { builtinModules } from 'node:module';
import path from 'node:path';
import type { BaseCheck, ReviewAxis, ReviewCandidate } from '../../shared/review';
import { git } from '../git/exec';
import { isAncestor } from '../bots/worktrees';
import { blobs, changedFiles, describeChange, ReviewHeld, tree, type Entry } from './snapshot';

/** Past this many files the target has changed too much to go through. */
const MOST_FILES = 3_000;
const MOST_BYTES = 2 * 1024 * 1024;

export type BaseResult = Pick<BaseCheck, 'files' | 'redo' | 'reason' | 'conflict' | 'newer'>;
/** Where the job and its target are now. `base`: a full commit id. */
export interface Now { head: string; base: string; brief: number }

/**
 * What changed on the target since the job left it that matters to the change, for the reviewer to see: its copy has none
 * of it. Undefined: that can't be told, so it gets everything.
 */
export async function movedBefore(root: string, { head, mergeBase }: { head: string; mergeBase: string }, target: string): Promise<string[] | undefined> {
  if (target === mergeBase) return [];
  const [ours, theirs] = await Promise.all([changedFiles(root, mergeBase, head), changedFiles(root, mergeBase, target)]);
  if (theirs.length > MOST_FILES) return undefined;
  const linked = await connected(root, { files: ours, commits: [head, mergeBase] }, { files: theirs, commits: [target, mergeBase] });
  return [...new Set([...theirs.filter((name) => ours.includes(name)), ...linked])];
}

const BOTH: ReviewAxis[] = ['standards', 'spec'];
const some = (names: readonly string[]): string => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;

/** The branch as it is on its host right now. Unlike `projectBase`, an old copy is no answer here. */
export async function freshTip(root: string, name: string): Promise<string | undefined> {
  const remotes = await git(root, ['remote']);
  if (remotes.code !== 0) return undefined;
  const remote = remotes.stdout.split(/\r?\n/).includes('origin');
  if (remote && (await git(root, ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${name}:refs/remotes/origin/${name}`], 30_000)).code !== 0) return undefined;
  const tip = await git(root, ['rev-parse', '--verify', '--quiet', `refs/${remote ? 'remotes/origin' : 'heads'}/${name}^{commit}`]);
  return tip.code === 0 ? tip.stdout.trim() : undefined;
}

const ask = (root: string, ...args: string[]) => git(root, ['--no-replace-objects', ...args], 60_000);
async function id(root: string, ...args: string[]): Promise<string> {
  const { code, stdout } = await ask(root, ...args);
  if (code !== 0 || !/^[0-9a-f]{40,64}\s*$/.test(stdout)) throw new ReviewHeld('Git can’t tell how the branches relate.');
  return stdout.trim();
}
/** The tree an automatic merge of the two would make, without touching a checkout. Undefined: they conflict. */
async function merged(root: string, one: string, other: string): Promise<string | undefined> {
  const { code, stdout } = await ask(root, 'merge-tree', '--write-tree', '--no-messages', one, other);
  if (code !== 0 && code !== 1) throw new ReviewHeld('Git can’t try the merge.');
  const [found] = /^[0-9a-f]{40,64}/.exec(stdout) ?? [];
  if (!found) throw new ReviewHeld('Git can’t try the merge.');
  return code === 0 ? found : undefined;
}

/** Applies the six rules of the spec. */
export async function checkBase(root: string, reviewed: Pick<ReviewCandidate, 'head' | 'mergeBase' | 'patchId' | 'brief' | 'target' | 'rulesDigest' | 'shown'>, now: Now): Promise<BaseResult> {
  try {
    return await check(root, reviewed, now);
  } catch (error) {
    return { files: [], redo: BOTH, reason: error instanceof ReviewHeld ? `the app can’t tell what it means (${error.message.replace(/\.$/, '')})` : 'the app can’t tell what it means' };
  }
}

async function check(root: string, reviewed: Parameters<typeof checkBase>[1], { head, base, brief }: Now): Promise<BaseResult> {
  const again = (reason: string, files: string[] = [], redo = BOTH): BaseResult => ({ files, redo, reason });
  // Of what the target had by then, the reviewer may have been shown nothing.
  const from = reviewed.shown ? reviewed.target.sha : reviewed.mergeBase;
  const newTask: ReviewAxis[] = brief === reviewed.brief ? [] : ['spec'];
  const done = (reason: string): BaseResult => newTask.length ? again('the criteria changed', [], newTask) : { files: [], redo: [], reason };
  if (head === reviewed.head && base === from) return done('it has not moved');
  const mergeBase = await id(root, 'merge-base', head, base);
  // 1. The same commit, or the target taken in and nothing else.
  if (head !== reviewed.head) {
    if (mergeBase === reviewed.mergeBase) return { ...again('the job has newer commits'), newer: true };
    const expected = await merged(root, reviewed.head, mergeBase);
    if (!expected) return again('its conflicts were resolved by hand');
    if (await id(root, 'rev-parse', '--verify', `${head}^{tree}`) !== expected) return again('the job took it in and changed more than that');
  }
  if (from !== base && !await isAncestor(root, from, base)) return again('its history was rewritten');
  // 2. They still merge by themselves.
  if (!await merged(root, head, base)) return { ...again('they conflict'), conflict: true };
  const [before, theirs, { changed, patchId, rulesDigest }] = await Promise.all([changedFiles(root, reviewed.mergeBase, reviewed.head), changedFiles(root, from, base), describeChange(root, mergeBase, head, base)]);
  if (patchId !== reviewed.patchId) return again('the change is another one there');
  if (theirs.length > MOST_FILES) return again(`${theirs.length} files changed there`);
  // 3. No file on both sides. Both names of a renamed file are listed.
  const ours = new Set([...before, ...changed]);
  const both = theirs.filter((name) => ours.has(name));
  if (both.length) return again(`both changed ${some(both)}`, both);
  // 4. No shared contract.
  const linked = await connected(root, { files: [...ours], commits: [head, reviewed.mergeBase] }, { files: theirs, commits: [base, from] });
  if (linked.length) return again(`it changed ${some(linked)}, which this change is connected with`, linked);
  // 5 and 6.
  if (rulesDigest !== reviewed.rulesDigest) return again(newTask.length ? 'the project’s rules and the criteria changed' : 'the project’s rules changed', [], ['standards', ...newTask]);
  return done(head === reviewed.head ? 'no shared files' : 'no shared files, and it was taken in without changes by hand');
}

// ---- what imports what ------------------------------------------------------------------------

const SCRIPT = /\.[cm]?[jt]sx?$/i;
/** They load nothing. Every other kind of file may, in a way this can't read. */
const INERT = /\.(?:md|txt|json|csv|snap|patch|lock|png|jpe?g|gif|webp|ico|icns|svg|woff2?|ttf|mp3|wav)$|(?:^|\/)(?:LICENSE|\.gitignore|\.gitattributes)$/i;
const LOADS = /(?:\bfrom|\bimport|\b(?:import|require|require\.resolve|mock|doMock|unmock|importActual|importOriginal|URL)\s*(?:<[^()]*>)?\s*\()\s*(['"`])([^'"`\n]+)\1/g;
/** What it loads is worked out as it runs. */
const COMPUTED = /\b(?:import|require)\s*\(\s*(?!\s*['"`])|\b(?:import|require)\s*\(\s*`[^`]*\$\{|\bimport\.meta\.glob\b|\brequire\.context\b/;
const ENDINGS = ['', '.ts', '.tsx', '.mts', '.cts', '.d.ts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.css', '.vue', '.svelte'];

interface Side { files: string[]; /** Where to read them: as they are now, and as they were. */ commits: [string, string] }

/** The files of `theirs` that a file of `ours` imports, or that import one of `ours`. */
async function connected(root: string, ours: Side, theirs: Side): Promise<string[]> {
  if (!theirs.files.length) return [];
  const trees = new Map(await Promise.all([...new Set([...ours.commits, ...theirs.commits])].map(async (commit) => [commit, await tree(root, commit)] as const)));
  const names = new Set([...trees.values()].flatMap((entries) => [...entries.keys()]));
  const packages = await packagesOf(root, [...trees.values()]);
  const versions = async ({ files, commits }: Side): Promise<Map<string, { to: Set<string>; open: boolean }>> => {
    const loads = new Map(files.map((name) => [name, { to: new Set<string>(), open: false }]));
    const entries = commits.flatMap((commit) => files.flatMap((name) => trees.get(commit)?.get(name) ?? []));
    for (const [name, load] of loads) if (!SCRIPT.test(name) && !INERT.test(name)) load.open = true;
    const readable = entries.filter((entry) => {
      const plain = entry.mode === '100644' || entry.mode === '100755';
      const load = loads.get(entry.path);
      if (load && (!plain || SCRIPT.test(entry.path) && entry.bytes > MOST_BYTES)) { load.open = true; return false; }
      return SCRIPT.test(entry.path);
    });
    for (const [at, blob] of (await blobs(root, readable)).entries()) {
      const name = readable[at]?.path ?? '';
      const load = loads.get(name);
      if (!load) continue;
      const text = blob.toString('utf8');
      if (COMPUTED.test(text)) load.open = true;
      for (const [, , target = ''] of text.matchAll(LOADS)) {
        const found = resolve(name, target, names, packages);
        if (found) for (const file of found) load.to.add(file); else load.open = true;
      }
    }
    return loads;
  };
  const [mine, others] = await Promise.all([versions(ours), versions(theirs)]);
  // Where nobody can tell what a file loads, its neighbours count as loaded.
  const openFolders = new Set([...mine].flatMap(([name, { open }]) => (open ? [path.posix.dirname(name)] : [])));
  const folders = new Set(ours.files.map((name) => path.posix.dirname(name)));
  const loaded = new Set([...mine.values()].flatMap(({ to }) => [...to]));
  return [...others].flatMap(([name, { to, open }]) => {
    const folder = path.posix.dirname(name);
    return loaded.has(name) || openFolders.has(folder) || open && folders.has(folder) || ours.files.some((file) => to.has(file)) ? [name] : [];
  });
}

/** Files it can mean, none for a package from outside, undefined if that can't be told. */
function resolve(from: string, target: string, names: ReadonlySet<string>, { outside, own, unclear }: Packages): string[] | undefined {
  if (target.startsWith('node:') || builtinModules.includes(target.split('/', 1)[0] ?? '')) return [];
  if (!/^\.\.?(?:\/|$)/.test(target)) {
    const name = target.split('/').slice(0, target.startsWith('@') ? 2 : 1).join('/');
    return outside.has(name) && !own.has(name) && !unclear ? [] : undefined;
  }
  const plain = path.posix.join(path.posix.dirname(from), target.replace(/[?#].*$/, '')).replace(/\/$/, '');
  const stem = plain.replace(/\.([cm]?)jsx?$/, '.$1');
  const found = [...ENDINGS.map((ending) => plain + ending), ...ENDINGS.slice(1).map((ending) => `${plain === '.' ? '' : `${plain}/`}index${ending}`), ...(stem === plain ? [] : [`${stem}ts`, `${stem}tsx`])].filter((name) => names.has(name));
  return found.length ? found : undefined;
}

interface Packages { outside: Set<string>; own: Set<string>; /** One of the lists could not be read. */ unclear?: boolean }
/** Packages the project gets from elsewhere, and those it holds itself. */
async function packagesOf(root: string, trees: readonly ReadonlyMap<string, Entry>[]): Promise<Packages> {
  const files = new Map(trees.flatMap((entries) => [...entries.values()].filter(({ path: name, mode }) => /(?:^|\/)package\.json$/.test(name) && !/(?:^|\/)node_modules\//.test(name) && mode.startsWith('100')).map((entry) => [entry.oid, entry] as const)));
  const found: Packages = { outside: new Set(), own: new Set() };
  for (const blob of await blobs(root, [...files.values()])) {
    try {
      const { name, dependencies, devDependencies, peerDependencies, optionalDependencies } = JSON.parse(blob.toString('utf8')) as Record<string, unknown>;
      if (typeof name === 'string') found.own.add(name);
      for (const list of [dependencies, devDependencies, peerDependencies, optionalDependencies]) for (const [key, version] of Object.entries(list ?? {})) {
        // A link to a folder of the project is no package from outside.
        if (typeof version === 'string' && !/^(?:workspace|file|link|portal):|^\.{0,2}\//.test(version)) found.outside.add(key); else found.own.add(key);
      }
    } catch {
      // It could name any package.
      found.unclear = true;
    }
  }
  return found;
}

// ---- hosted checks ----------------------------------------------------------------------------

/** Whether an edit of the pull request's description makes this workflow run again, by the target's own copy of it. */
export async function runsOnEdit(root: string, base: string, workflow: string): Promise<boolean> {
  const listed = await ask(root, 'ls-tree', '-z', '--name-only', base, '--', '.github/workflows/');
  for (const file of listed.stdout.split('\0').filter((name) => /\.ya?ml$/.test(name))) {
    const { code, stdout } = await ask(root, 'cat-file', 'blob', `${base}:${file}`);
    const named = /^name:\s*['"]?(.+?)['"]?\s*(?:#.*)?$/m.exec(stdout)?.[1] ?? file;
    if (code !== 0 || named !== workflow) continue;
    const [trigger = ''] = /^ {2}pull_request:[^\n]*\n(?:(?: {3,}[^\n]*|\s*)\n)*/m.exec(stdout.replace(/(^|\s)#.*$/gm, '$1')) ?? [];
    const [, inline, list = ''] = /^\s+types:[ \t]*(?:\[([^\]]*)\]|\n((?:\s+-[^\n]*\n)+))/m.exec(trigger) ?? [];
    return (inline ?? list).split(/[\s,\-'"]+/).includes('edited');
  }
  return false;
}

/** The project's own words that ask for a draft, on the branch pull requests go to. */
export async function draftRule(root: string, base: string): Promise<{ file: string; says: string } | undefined> {
  for (const file of ['.vstack/merge.md', 'AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', '.github/CONTRIBUTING.md', 'docs/CONTRIBUTING.md']) {
    const { code, stdout } = await ask(root, 'cat-file', 'blob', `${base}:${file}`);
    const says = code === 0 ? stdout.split(/(?<=[.!?])\s+|\n/).find((sentence) => /\bdraft\b[^.]*\b(?:while|until|unless|before)\b/i.test(sentence) && /\b(?:PRs?|pull requests?)\b/i.test(sentence)) : undefined;
    if (says) return { file, says: says.replace(/[*_`]/g, '').trim().slice(0, 200) };
  }
  return undefined;
}
