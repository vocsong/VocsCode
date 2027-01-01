/**
 * The folder a reviewer sees: the files of one commit and what it needs to judge them, outside every project.
 * Read from Git's objects instead of checked out, so no filter, attribute, hook or link of the project takes part,
 * and the bytes are those of the commit.
 */
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { gitBin } from '../git/exec';
import { spawnTool } from '../harness/spawn';
import { rmrf } from '../util/fs';
import { byCodeUnit } from '../../shared/compare';

/** The review can't be done, for a reason the user should read. */
export class ReviewHeld extends Error {}

/** Larger projects are held: such a copy would take minutes and gigabytes for every session. */
export const COPY_LIMITS = { files: 60_000, bytes: 400 * 1024 * 1024 } as const;
const CHUNK = { files: 2_000, bytes: 24 * 1024 * 1024 };
const LIST_BYTES = 64 * 1024 * 1024;

export interface Entry { path: string; mode: string; oid: string; bytes: number }
type Tree = Map<string, Entry>;

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

/** Binary-safe, unlike the shared runner, and refuses output it can't hold in full. */
export function read(root: string, args: string[], options: { input?: string | Buffer; max?: number } = {}): Promise<Buffer> {
  const max = options.max ?? LIST_BYTES;
  return new Promise((resolve, reject) => {
    // Without input there is no pipe for it: Git can be gone before that is closed, which looks like a failure on Linux and macOS.
    const child = spawnTool(gitBin(), ['--no-replace-objects', ...args], { cwd: root, stdio: [options.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let trouble = '';
    const fail = (reason: string) => { trouble ||= reason; child.kill(); };
    const timer = setTimeout(() => { fail('Git took too long to read this commit.'); }, 120_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > max) fail('This change is too large to review.'); else chunks.push(chunk);
    });
    let said = '';
    child.stderr?.on('data', (chunk: Buffer) => { said = (said + chunk.toString('utf8')).slice(0, 500); });
    child.stdin?.on('error', () => { fail('Git stopped reading this commit.'); });
    child.on('error', () => { clearTimeout(timer); reject(new ReviewHeld('Git could not be started.')); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (trouble || code !== 0) reject(new ReviewHeld(trouble || `Git could not read this commit: ${said.trim().split('\n')[0] ?? ''}`));
      else resolve(Buffer.concat(chunks));
    });
    child.stdin?.end(options.input);
  });
}

export async function tree(root: string, commit: string): Promise<Tree> {
  const found: Tree = new Map();
  for (const line of (await read(root, ['ls-tree', '-r', '-z', '-l', '--full-tree', commit])).toString('utf8').split('\0')) {
    const [, mode, oid, size, name] = /^(\d+) \w+ ([0-9a-f]+) +(\d+|-)\t([\s\S]+)$/.exec(line) ?? [];
    if (mode && oid && size && name) found.set(name, { path: name, mode, oid, bytes: Number(size) || 0 });
  }
  return found;
}

const SUBMODULE = '160000';
/** Git allows names that would leave the folder, or mean another file on this computer. */
function unsafeName(name: string): boolean {
  return name.split('/').some((part) => !part || part === '.' || part === '..' || /^\.git$/i.test(part)
    || (process.platform === 'win32' && (/[<>:"|?*\\\u0000-\u001f]|[. ]$/.test(part) || /^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(?:\.|$)/i.test(part))));
}

const RULE_BYTES = 1024 * 1024;
const RULE_FILE = /^(?:agents|claude|contributing|conventions)\.md$/i;
const DEPENDENCIES = /(?:^|\/)node_modules\//;
const MAX_RULES = 60;
/** Rules for the whole project, those of the folders the change is in, and the documents they point to. */
async function rulesFor(repo: string, base: Tree, changed: readonly string[]): Promise<Entry[]> {
  const folders = new Set(['.', 'docs', '.github', '.vstack', '.claude']);
  for (const file of changed) for (let at = path.posix.dirname(file); at !== '.'; at = path.posix.dirname(at)) folders.add(at);
  const rules = [...base.values()].filter(({ path: name, mode, bytes }) => {
    const folder = path.posix.dirname(name);
    return mode !== SUBMODULE && bytes <= RULE_BYTES && folders.has(folder) && (RULE_FILE.test(path.posix.basename(name)) || (folder === '.vstack' && /\.(?:md|json)$/.test(name)));
  });
  const found = new Map(rules.map((entry) => [entry.path, entry]));
  const texts = rules.filter(({ path: name }) => name.endsWith('.md') || RULE_FILE.test(path.posix.basename(name)));
  for (const [at, blob] of (await blobs(repo, texts)).entries()) {
    const folder = path.posix.dirname(texts[at]?.path ?? '');
    for (const [, linked, imported] of blob.toString('utf8').matchAll(/\]\(<?([^)#\s>]+\.md)\b|(?:^|\s)@([\w./-]+\.md)\b/gi)) {
      const entry = base.get(path.posix.normalize(path.posix.join(folder, linked ?? imported ?? '')));
      if (entry && entry.mode !== SUBMODULE && entry.bytes <= RULE_BYTES && found.size < MAX_RULES) found.set(entry.path, entry);
    }
  }
  return [...found.values()];
}

/** Reads these in one go and checks each against its own id. */
export async function blobs(repo: string, entries: readonly Entry[]): Promise<Buffer[]> {
  if (!entries.length) return [];
  const data = await read(repo, ['cat-file', '--batch'], { input: entries.map(({ oid }) => `${oid}\n`).join(''), max: entries.reduce((sum, { bytes }) => sum + bytes + 200, 0) });
  let at = 0;
  return entries.map((entry) => {
    const end = data.indexOf(10, at);
    const start = end + 1;
    const blob = data.subarray(start, start + entry.bytes);
    if (end < 0 || data.toString('latin1', at, end) !== `${entry.oid} blob ${entry.bytes}` || createHash(entry.oid.length === 40 ? 'sha1' : 'sha256').update(`blob ${blob.length}\0`).update(blob).digest('hex') !== entry.oid) throw new ReviewHeld(`Git could not read ${entry.path} of this commit.`);
    at = start + entry.bytes + 1;
    return blob;
  });
}

/** With both names of a renamed file. */
export const changedFiles = async (root: string, from: string, to: string): Promise<string[]> =>
  (await read(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', from, to])).toString('utf8').split('\0').filter(Boolean);
const patch = (root: string, from: string, to: string, files: readonly string[] = []): Promise<Buffer> => read(root, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--full-index', '-M', from, to, '--', ...files]);

/** What a review of `head` against `mergeBase` would be bound to. The rules are those of `target`, the tip it is to land on. */
export async function describeChange(root: string, mergeBase: string, head: string, target = mergeBase): Promise<{ changed: string[]; patchId: string; rulesDigest: string }> {
  const work = [changedFiles(root, mergeBase, head), tree(root, target), patch(root, mergeBase, head)] as const;
  await Promise.allSettled(work); // No Git process is still at work in the project once this has failed.
  const [changed, base, diff] = await Promise.all(work);
  const id = diff.length ? (await read(root, ['patch-id', '--stable'], { input: diff })).toString('utf8').split(' ', 1)[0] ?? '' : '';
  return { changed, patchId: id, rulesDigest: sha256((await rulesFor(root, base, changed)).map(({ path: name, oid }) => `${oid} ${name}\n`).join('')) };
}

export interface CopyRequest {
  id: string;
  /** The checkout the commit is in. */
  repo: string;
  /** None of these may contain the copy. */
  outside: readonly string[];
  head: string;
  mergeBase: string;
  brief: string;
  /** Round 2: what was found before, and the commit it was found in. */
  earlier?: { findings: string; head: string };
  /** For an investigator: its one question with both sides, and what the app saw of a test. */
  question?: { text: string; seen?: string };
  /** The tip it is to land on, whose rules count. `moved`: something changed there that matters here, in these files or, if none is named, in any. */
  target?: { sha: string; moved?: readonly string[] };
}

export interface ReviewCopy {
  id: string;
  /** Its real path: the session's folder, and all the gate lets it read. */
  root: string;
  manifest: string;
  /** Files of the commit, by their name in the project. */
  source: ReadonlySet<string>;
  /** What was put beside them, such as `input/brief.md`. */
  input: ReadonlySet<string>;
  changed: readonly string[];
  limitations: readonly string[];
}

const within = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};
/** Files and their hashes. A link makes it unusable: it could lead anywhere. */
async function fingerprint(root: string): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const names: string[] = [];
  const walk = async (folder: string): Promise<void> => {
    for (const entry of await fs.readdir(path.join(root, folder), { withFileTypes: true })) {
      const name = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile()) names.push(name);
      else throw new ReviewHeld('The review copy contains a link.');
    }
  };
  await walk('');
  for (let at = 0; at < names.length; at += 32) await Promise.all(names.slice(at, at + 32).map(async (name) => { files.set(name, sha256(await fs.readFile(path.join(root, name)))); }));
  return files;
}
const digest = (files: ReadonlyMap<string, string>): string => sha256([...files].map(([name, hash]) => `${hash} ${name}\n`).sort(byCodeUnit).join(''));

/** Of `input/manifest.json`, what its review is held to. */
const made = z.object({ changed: z.array(z.string()), limitations: z.array(z.string()) });

export class ReviewCopies {
  private readonly folder: string;
  constructor(userData: string) { this.folder = path.join(userData, 'review-copies'); }

  /** Left over from a run that was cut off. Only what this app made there: anything else is somebody's. */
  async clear(ids: readonly string[]): Promise<void> { for (const id of ids) await this.remove(id); }

  async remove(id: string): Promise<void> {
    if (!/^rev_[0-9a-z]+$/.test(id)) throw new ReviewHeld('That is no review copy.');
    await rmrf(path.join(this.folder, id));
  }

  async make(request: CopyRequest): Promise<ReviewCopy> {
    await fs.mkdir(this.folder, { recursive: true });
    const folder = await fs.realpath(this.folder);
    for (const project of request.outside) {
      if (within(await fs.realpath(project).catch(() => path.resolve(project)), folder)) throw new ReviewHeld('The app keeps its data inside this project, so a reviewer can’t be kept apart from it.');
    }
    const root = path.join(folder, request.id);
    await fs.mkdir(root);
    try {
      return await this.fill(root, request);
    } catch (error) {
      await rmrf(root);
      throw error;
    }
  }

  /** The copy a review goes on with. Undefined if it is gone, or is no longer the one that was made. */
  async open(id: string, manifest: string | undefined): Promise<ReviewCopy | undefined> {
    if (!/^rev_[0-9a-z]+$/.test(id) || !manifest) return undefined;
    try {
      const root = path.join(await fs.realpath(this.folder), id);
      const all = [...await fingerprint(root)];
      if (digest(new Map(all)) !== manifest) return undefined;
      const { changed, limitations } = made.parse(JSON.parse(await fs.readFile(path.join(root, 'input', 'manifest.json'), 'utf8')));
      const under = (folder: string) => all.flatMap(([name]) => (name.startsWith(folder) ? [name] : []));
      return { id, root, manifest, input: new Set(under('input/')), source: new Set(under('source/').map((name) => name.slice('source/'.length))), changed, limitations };
    } catch {
      // As good as gone: it can't be used, and another one can be made.
      return undefined;
    }
  }

  private async fill(root: string, { id, repo, head, mergeBase, brief, earlier, question, target }: CopyRequest): Promise<ReviewCopy> {
    const work = [
      tree(repo, head), tree(repo, mergeBase), changedFiles(repo, mergeBase, head), patch(repo, mergeBase, head), earlier ? patch(repo, earlier.head, head) : Promise.resolve(undefined),
      target?.moved ? patch(repo, mergeBase, target.sha, target.moved) : Promise.resolve(undefined), target ? tree(repo, target.sha) : Promise.resolve(undefined)
    ] as const;
    await Promise.allSettled(work);
    const [source, base, changed, diff, since, moved, rules = base] = await Promise.all(work);
    const limitations: string[] = [...source.keys()].some((name) => DEPENDENCIES.test(name)) ? ['This project keeps installed packages (node_modules) in Git. They are not in the copy.'] : [];
    const wanted = [
      ...[...source.values()].filter(({ path: name }) => !DEPENDENCIES.test(name)).map((entry) => ({ entry, to: `source/${entry.path}` })),
      ...changed.filter((name) => !DEPENDENCIES.test(name)).flatMap((name) => { const entry = base.get(name); return entry ? [{ entry, to: `input/base/${name}` }] : []; }),
      ...(await rulesFor(repo, rules, changed)).map((entry) => ({ entry, to: `input/rules/${entry.path}` }))
    ];
    const total = wanted.reduce((sum, { entry }) => sum + entry.bytes, 0);
    if (wanted.length > COPY_LIMITS.files || total > COPY_LIMITS.bytes) throw new ReviewHeld('This project is too large for a review copy.');

    const taken = new Map<string, string>();
    const fold = process.platform === 'linux' ? (name: string) => name : (name: string) => name.toLowerCase();
    const files = wanted.filter(({ entry, to }) => {
      if (entry.mode === SUBMODULE) { limitations.push(`${entry.path} is a submodule. Its files are not in the copy.`); return false; }
      const key = fold(to);
      if (unsafeName(entry.path) || taken.has(key)) { limitations.push(`${JSON.stringify(entry.path)} can’t be kept under that name on this computer and is not in the copy.`); return false; }
      taken.set(key, to);
      return true;
    });
    for (let at = 0; at < files.length;) {
      let end = at;
      for (let bytes = 0; end < files.length && end - at < CHUNK.files && (end === at || bytes + (files[end]?.entry.bytes ?? 0) <= CHUNK.bytes); end++) bytes += files[end]?.entry.bytes ?? 0;
      const part = files.slice(at, end);
      await this.write(root, repo, part, limitations);
      at = end;
    }

    const put = async (name: string, data: string | Buffer) => {
      await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
      await fs.writeFile(path.join(root, name), data, { flag: 'wx' });
    };
    await fs.mkdir(path.join(root, 'source'), { recursive: true });
    await put('input/brief.md', brief);
    await put('input/diff.patch', diff);
    if (earlier && since) { await put('input/earlier-findings.json', earlier.findings); await put('input/since.patch', since); }
    if (moved) await put('input/target.patch', moved);
    if (question) await put('input/question.md', question.text);
    if (question?.seen) await put('input/seen.txt', question.seen);
    await put('input/manifest.json', JSON.stringify({ head, mergeBase, changed, limitations, files: Object.fromEntries(await fingerprint(root)) }, null, 1));
    const all = await fingerprint(root);
    return { id, root, manifest: digest(all), input: new Set([...all.keys()].filter((name) => name.startsWith('input/'))), source: new Set(files.flatMap(({ entry, to }) => (to.startsWith('source/') ? [entry.path] : []))), changed, limitations };
  }

  private async write(root: string, repo: string, files: readonly { entry: Entry; to: string }[], limitations: string[]): Promise<void> {
    const data = await blobs(repo, files.map(({ entry }) => entry));
    const found = files.flatMap(({ entry, to }, at) => {
      const blob = data[at];
      if (!blob) return [];
      if (to.startsWith('source/') && blob.length < 1024 && blob.toString('latin1', 0, 40).startsWith('version https://git-lfs.github.com/spec/')) limitations.push(`${entry.path} is kept in Git LFS. Only its pointer is in the copy.`);
      return [{ to: path.join(root, to), blob }];
    });
    await Promise.all([...new Set(found.map(({ to }) => path.dirname(to)))].map((folder) => fs.mkdir(folder, { recursive: true })));
    for (let next = 0; next < found.length; next += 64) await Promise.all(found.slice(next, next + 64).map(({ to, blob }) => fs.writeFile(to, blob, { flag: 'wx' })));
  }

  /** Why the copy is no longer the one that was made. */
  async changed(copy: ReviewCopy): Promise<string | undefined> {
    try {
      return digest(await fingerprint(copy.root)) === copy.manifest ? undefined : 'The review copy changed during the review, so its result doesn’t count.';
    } catch {
      return 'The review copy could not be checked after the review, so its result doesn’t count.';
    }
  }
}
