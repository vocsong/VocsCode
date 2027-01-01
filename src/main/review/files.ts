/**
 * Files as they are now, taken by content: uncommitted work, or a folder without Git. They become commits in a
 * repository of their own beside the app's data, so a review copy is made of them like of any other commit.
 * Nothing is written to the user's folder or its Git data.
 */
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { byCodeUnit } from '../../shared/compare';
import { OWN_LIMITS, type FileDigest, type LeftOut } from '../../shared/own-review';
import { git } from '../git/exec';
import { rmrf } from '../util/fs';
import { read, ReviewHeld, tree } from './snapshot';

export interface Taken { digests: FileDigest[]; data: Map<string, Buffer>; leftOut: LeftOut[] }

/** Names that usually hold a key or a password. */
const SECRET = /^(?:\.env(?:\.(?!example$|sample$|template$|dist$).+)?|\.(?:npmrc|netrc|_netrc|pgpass|htpasswd|git-credentials|dockercfg|pypirc)|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|ovpn)|id_(?:rsa|dsa|ecdsa|ed25519)(?:_.*)?|(?:credentials?|secrets?)(?:\.[\w.-]+)?|(?:client_secret|service[-_]?account).*\.json|auth\.json)$/i;
export const maySecret = (name: string): boolean => SECRET.test(path.posix.basename(name)) || /(?:^|\/)\.(?:ssh|aws|gnupg|azure|kube)\//i.test(name);

const inside = (root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

/** Why this one is not taken. A link is never followed, neither the file itself nor a folder on the way to it. */
async function refusal(root: string, name: string): Promise<string | undefined> {
  if (maySecret(name)) return 'may hold a password or key';
  const target = path.resolve(root, name);
  if (!inside(root, target)) return 'is outside this folder';
  const stat = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined; throw error; });
  if (!stat) return undefined;
  if (stat.isSymbolicLink()) return 'is a link';
  if (stat.isDirectory()) return 'is a project of its own';
  if (!stat.isFile()) return 'is no ordinary file';
  const [real, realRoot] = await Promise.all([fs.realpath(target), fs.realpath(root)]);
  return path.relative(path.join(realRoot, path.relative(root, target)), real) ? 'is reached through a link' : undefined;
}

/** The files a plain folder offers, as Git would list them: without what its ignore files name. */
export async function plainFiles(root: string, scratch: string): Promise<{ files: string[]; leftOut: LeftOut[]; more: number }> {
  await fs.mkdir(path.dirname(scratch), { recursive: true });
  await rmrf(scratch);
  try {
    if ((await git(path.dirname(scratch), ['init', '--quiet', '--bare', '--template=', scratch])).code !== 0) throw new ReviewHeld('Git could not be started, so the app can’t tell which files to leave out.');
    const list = async (...args: string[]) => (await read(root, [`--git-dir=${scratch}`, `--work-tree=${root}`, 'ls-files', '--others', '-z', '--exclude=node_modules/', '--exclude=.vocs-code/', '--exclude-standard', ...args])).toString('utf8').split('\0').filter(Boolean);
    const [found, ignored] = await Promise.all([list(), list('--ignored', '--directory')]);
    const checked = await sort(root, found.sort(byCodeUnit));
    return { files: checked.files.slice(0, OWN_LIMITS.files), more: Math.max(0, checked.files.length - OWN_LIMITS.files), leftOut: [...checked.leftOut, ...ignored.map((name) => ({ path: name, why: 'is ignored' }))] };
  } finally {
    await rmrf(scratch);
  }
}

/** Those that can be reviewed, and why the others can't. */
export async function sort(root: string, names: readonly string[]): Promise<{ files: string[]; leftOut: LeftOut[] }> {
  const why: (string | undefined)[] = [];
  for (let at = 0; at < names.length; at += 64) why.push(...await Promise.all(names.slice(at, at + 64).map(async (name) => name.endsWith('/') ? 'is a project of its own' : refusal(root, name))));
  return { files: names.filter((_, at) => !why[at]), leftOut: names.flatMap((name, at) => { const reason = why[at]; return reason ? [{ path: name, why: reason }] : []; }) };
}

/** Reads each once, so what is hashed is what is reviewed. */
export async function take(root: string, names: readonly string[]): Promise<Taken> {
  if (names.length > OWN_LIMITS.files) throw new ReviewHeld(`At most ${OWN_LIMITS.files} files fit into one review. Choose fewer.`);
  const { files, leftOut } = await sort(root, [...new Set(names)].sort(byCodeUnit));
  const taken: Taken = { digests: [], data: new Map(), leftOut };
  let bytes = 0;
  for (const name of files) {
    let handle: fs.FileHandle;
    try { handle = await fs.open(path.join(root, name), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ReviewHeld(`${name} can’t be read.`);
      taken.digests.push({ path: name });
      continue;
    }
    try {
      bytes += (await handle.stat()).size;
      if (bytes > OWN_LIMITS.bytes) throw new ReviewHeld('These files are too large for one review. Choose fewer.');
      const data = await handle.readFile();
      taken.data.set(name, data);
      taken.digests.push({ path: name, sha256: createHash('sha256').update(data).digest('hex') });
    } finally { await handle.close(); }
    // Swapped for a link while it was read.
    if (await refusal(root, name)) throw new ReviewHeld(`${name} changed while it was read. Try again.`);
  }
  return taken;
}

const quoted = (name: string): string => `"${name.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')}"`;

/** Two commits in a repository of their own: what was there before, and these files on top. `from`: the checkout's commit, whose objects are only read. Files of it that may be secret are in neither. */
export async function commitTaken(dir: string, { digests, data }: Taken, from?: { root: string; head: string }): Promise<{ base: string; head: string }> {
  await fs.mkdir(path.dirname(dir), { recursive: true });
  let format = 'sha1';
  let objects = '';
  if (from) {
    const [kind, common] = await Promise.all([git(from.root, ['rev-parse', '--show-object-format']), git(from.root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])]);
    if (kind.code !== 0 || common.code !== 0) throw new ReviewHeld('Git could not read this project.');
    format = kind.stdout.trim();
    objects = path.join(common.stdout.trim(), 'objects');
  }
  if ((await git(path.dirname(dir), ['init', '--quiet', '--bare', '--template=', `--object-format=${format}`, dir])).code !== 0) throw new ReviewHeld('Git could not keep these files for the review.');
  if (from) await fs.writeFile(path.join(dir, 'objects', 'info', 'alternates'), `${objects.replaceAll('\\', '/')}\n`);
  const modes = from ? await tree(dir, from.head) : new Map<string, { mode: string }>();
  const parts: (string | Buffer)[] = [];
  const names = [...data];
  for (const [at, [, blob]] of names.entries()) parts.push(`blob\nmark :${at + 1}\ndata ${blob.length}\n`, blob, '\n');
  const commit = (branch: string) => `commit refs/heads/${branch}\ncommitter Vocs Code <vocs-code@localhost> 0 +0000\ndata 0\n`;
  const secret = [...modes.keys()].filter(maySecret);
  const ownBase = !from || secret.length > 0;
  if (ownBase) parts.push(commit('base'), ...(from ? [`from ${from.head}\n`] : []), ...secret.map((name) => `D ${quoted(name)}\n`), '\n');
  parts.push(commit('files'), `from ${ownBase ? 'refs/heads/base' : from.head}\n`);
  for (const { path: name, sha256 } of digests) if (!sha256) parts.push(`D ${quoted(name)}\n`);
  for (const [at, [name]] of names.entries()) parts.push(`M ${modes.get(name)?.mode === '100755' ? '100755' : '100644'} :${at + 1} ${quoted(name)}\n`);
  parts.push('\ndone\n');
  await read(dir, ['fast-import', '--quiet', '--done'], { input: Buffer.concat(parts.map((part) => Buffer.from(part as string))) });
  const [head, base] = await Promise.all(['files', 'base'].map(async (branch) => branch === 'base' && !ownBase ? from.head : (await read(dir, ['rev-parse', '--verify', `refs/heads/${branch}`])).toString('utf8').trim()));
  if (!head || !base) throw new ReviewHeld('Git could not keep these files for the review.');
  return { base, head };
}
