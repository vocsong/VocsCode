/** Application file policy, not confinement for tools or other OS processes. */
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { disk, diskFs as fs } from '../util/disk-fs';

export const BOT_STORE_FILENAME = 'bots.json';
export const REVIEW_STORE_FILENAME = 'bot-reviews.json';
export const OWN_REVIEW_STORE_FILENAME = 'own-reviews.json';
/** Whether the user stopped all automation. */
export const AUTOMATION_FILENAME = 'bot-automation.json';
const STORES = [BOT_STORE_FILENAME, REVIEW_STORE_FILENAME, OWN_REVIEW_STORE_FILENAME, AUTOMATION_FILENAME];
const nativePath = promisify(disk.realpath.native);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const loop = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ELOOP';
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
  return /^(?:bots|bot-reviews|own-reviews|bot-automation)\.json(?:\.(?:last-good|damaged-\d+)\.tmp)?(?:\.\d+\.\d+\.\d+\.tmp)?$/.test(name);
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
    const pathspecs = relatives.flatMap((relative) => STORES.flatMap((file) => {
      const prefix = relative ? `${relative.split(path.sep).join('/')}/` : '';
      // Leave Git no literal prefix: even an exclusion can otherwise name an ignored parent.
      const name = `${prefix}${file}`;
      const first = name.charAt(0);
      // Git folds the filename under icase, but not single-character class members.
      const members = /^[a-zA-Z]$/.test(first) ? first.toUpperCase() + first.toLowerCase() : (/[!^\\]/.test(first) ? '\\' : '') + first;
      // Git's glob classes match bytes. For non-ASCII names, escape the leading byte instead.
      const start = /^[\x20-\x7e]$/.test(first) ? `[${members}]` : `\\${first}`;
      const glob = start + name.slice(1).replace(/[\\*?[\]]/g, (character) => character === '\\' ? '\\\\' : `[${character}]`);
      return [`:(exclude,glob${icase})${glob}`, `:(exclude,glob${icase})${glob}.*.tmp`];
    }));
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
        if (opened) throw error;
        // An unresolvable link has no target to compare. Only relax the metadata check.
        if (loop(error)) return null;
        if (!missing(error)) throw error;
        // Also reserve a not-yet-created file reached through an existing directory alias.
        const parent = await nativePath(path.dirname(target)).catch((parentError: unknown) => {
          if (loop(parentError)) return null;
          if (!missing(parentError)) throw parentError;
          return path.dirname(target);
        });
        return parent === null ? null : path.join(parent, path.basename(target));
      });
      if (canonical === null) return false;
      if (this.named(canonical, root)) return true;
      const current = await fs.stat(canonical, { bigint: true }).catch((error: unknown) => {
        if (!opened && (missing(error) || loop(error))) return null;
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
