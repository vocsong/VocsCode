/** Application file policy, not confinement for tools or other OS processes. */
import { promises as fs, realpath, type BigIntStats } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

export const BOT_STORE_FILENAME = 'bots.json';
const nativePath = promisify(realpath.native);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;

function pathKey(target: string): string {
  const absolute = path.resolve(target);
  if (process.platform !== 'win32') return absolute;
  const { root } = path.parse(absolute);
  return root.toLowerCase() + absolute.slice(root.length).split(path.sep)
    .map((part) => (part.split(':', 1)[0] ?? '').replace(/[ .]+$/, '').toLowerCase()).join(path.sep);
}

function reserved(name: string): boolean {
  // Match writeJson's adjacent atomic temporary namespace, including files from an interrupted write.
  return name === BOT_STORE_FILENAME || /^bots\.json\.\d+\.\d+\.\d+\.tmp$/.test(name);
}

export const PRIVATE_FILE_ERROR = 'Private file is not available.';

export class BotPrivateFiles {
  private readonly root: string;
  constructor(userData: string) { this.root = path.resolve(userData); }

  private named(target: string, root: string): boolean {
    const key = pathKey(target);
    return path.dirname(key) === pathKey(root) && reserved(path.basename(key));
  }

  async namespaceWithin(directory: string): Promise<boolean> {
    try {
      const canonicalDir = pathKey(await nativePath(directory));
      const root = await nativePath(this.root).catch((error: unknown) => {
        if (!missing(error)) throw error;
        return this.root;
      });
      const relative = path.relative(canonicalDir, pathKey(root));
      return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    } catch {
      return true;
    }
  }

  /** Git uses root-relative pathspecs; preserve components and let Git fold case on Windows. */
  async stagingExclusions(directory: string): Promise<{ pathspecs: string[]; reserves: (target: string) => boolean }> {
    const canonical = async (target: string) => nativePath(target).catch((error: unknown) => {
      if (!missing(error)) throw error;
      return target;
    });
    const roots = new Set([this.root, await canonical(this.root)]);
    const directories = new Set([directory, await canonical(directory)]);
    const relativeRoots = new Set<string>();
    for (const base of directories) {
      for (const root of roots) {
        const relative = path.relative(base, root);
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
        relativeRoots.add(relative);
      }
    }
    const icase = process.platform === 'win32' ? ',icase' : '';
    const relatives = [...relativeRoots];
    const pathspecs = relatives.flatMap((relative) => {
      const prefix = relative ? `${relative.split(path.sep).join('/')}/` : '';
      // Use singleton character classes for literal glob characters. Git treats a literal
      // pathspec as an explicit request to add its ignored parent, even on an exclusion.
      const globPrefix = prefix.replace(/[\\*?[\]]/g, (character) => character === '\\' ? '\\\\' : `[${character}]`);
      return [`:(exclude,glob${icase})${globPrefix}[b]ots.json`, `:(exclude,glob${icase})${globPrefix}${BOT_STORE_FILENAME}.*.tmp`];
    });
    return { pathspecs, reserves: (target) => relatives.some((relative) => this.named(target, path.join(directory, relative))) };
  }

  /** A fresh metadata snapshot, not a substitute for checking opened file handles. */
  async aliasState(): Promise<'missing' | 'alias-free' | 'uncertain'> {
    try {
      const names = await fs.readdir(this.root).catch((error: unknown) => {
        if (missing(error)) return null;
        throw error;
      });
      if (!names) return 'missing';
      for (const name of names) {
        const target = path.join(this.root, name);
        if (!reserved(path.basename(pathKey(target)))) continue;
        // lstat also rejects reserved symlinks (including dangling ones).
        const stat = await fs.lstat(target, { bigint: true }).catch((error: unknown) => {
          if (missing(error)) return null;
          throw error;
        });
        if (stat && (!stat.isFile() || stat.ino === 0n || stat.nlink !== 1n)) return 'uncertain';
      }
      return 'alias-free';
    } catch {
      return 'uncertain';
    }
  }

  async blocks(target: string, opened?: BigIntStats): Promise<boolean> {
    if (this.named(target, this.root)) return true;
    try {
      const root = await nativePath(this.root).catch((error: unknown) => {
        if (!missing(error)) throw error;
        return this.root;
      });
      if (this.named(target, root)) return true;
      const canonical = await nativePath(target).catch(async (error: unknown) => {
        if (!missing(error) || opened) throw error;
        // Also reserve a not-yet-created file reached through an existing directory alias.
        const parent = await nativePath(path.dirname(target)).catch((parentError: unknown) => {
          if (!missing(parentError)) throw parentError;
          return path.dirname(target);
        });
        return path.join(parent, path.basename(target));
      });
      if (this.named(canonical, root)) return true;
      const current = await fs.stat(canonical, { bigint: true }).catch((error: unknown) => {
        if (!opened && missing(error)) return null;
        throw error;
      });
      const identity = opened ?? current;
      if (identity?.ino === 0n && (opened || identity.nlink !== 1n)) {
        // Inodes can be unavailable on some volumes. A different device still rules out
        // a hard link to the store; require the path and the open handle to agree on it.
        if (opened && (!current || current.dev !== opened.dev || current.ino !== 0n || current.nlink !== opened.nlink)) return true;
        return identity.dev === (await fs.stat(root, { bigint: true })).dev;
      }
      if (opened && (!current || !sameIdentity(opened, current))) return true;
      if (!identity?.isFile() || identity.nlink === 1n) return false;
      // realpath cannot detect a hard link. Compare metadata against the reserved namespace,
      // using the open descriptor's identity when authorizing bytes. An unstable link count or
      // missing identity is not permission to read.
      if (identity.nlink < 1n || identity.ino === 0n || current?.nlink !== identity.nlink) return true;
      const names = await fs.readdir(root).catch((error: unknown) => {
        if (missing(error)) return [];
        throw error;
      });
      for (const name of names) {
        if (!reserved(path.basename(pathKey(path.join(root, name))))) continue;
        const stat = await fs.stat(path.join(root, name), { bigint: true });
        if (stat.ino === 0n || sameIdentity(identity, stat)) return true;
      }
      return false;
    } catch {
      return true;
    }
  }
}
