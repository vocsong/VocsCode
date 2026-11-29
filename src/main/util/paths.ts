/**
 * Path identity and containment for the main process. One implementation, explicit semantics:
 *
 * - Paths are resolved first, so `.`/`..` segments, mixed separators (Windows) and trailing
 *   separators never change an answer.
 * - Windows compares case-insensitively (as its file systems do by default); POSIX compares exactly.
 * - Containment is decided on whole path segments: `/repo/..foo` is inside `/repo`, `/repo-other`
 *   is not, and a different drive or UNC share is never inside.
 * - Whether the root itself counts is the caller's choice (`allowRoot`), never a default.
 *
 * These are lexical checks. Callers that must not follow links resolve with `realpath` first.
 * `platform` exists for tests; production code leaves it at the running platform.
 */
import path from 'node:path';

type PathPlatform = NodeJS.Platform;

const pathFor = (platform: PathPlatform): path.PlatformPath => (platform === 'win32' ? path.win32 : path.posix);

/** A comparable key for a path: resolved, and case-folded on Windows. Use it for Map/Set keys. */
export function pathKey(value: string, platform: PathPlatform = process.platform): string {
  const resolved = pathFor(platform).resolve(value);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when both name the same location (see `pathKey`). */
export function samePath(a: string, b: string, platform: PathPlatform = process.platform): boolean {
  return pathKey(a, platform) === pathKey(b, platform);
}

export interface WithinOptions {
  /** Whether `target` equal to `root` counts as within it. */
  allowRoot: boolean;
  platform?: PathPlatform;
}

/** True when `target` is `root` itself (only with `allowRoot`) or lies below it. */
export function isWithin(root: string, target: string, options: WithinOptions): boolean {
  const platform = options.platform ?? process.platform;
  const p = pathFor(platform);
  const relative = p.relative(pathKey(root, platform), pathKey(target, platform));
  if (relative === '') return options.allowRoot;
  // `..` alone or as the first segment leaves the root; `..foo` is an ordinary child name.
  // An absolute result means a different drive or share.
  return relative !== '..' && !relative.startsWith(`..${p.sep}`) && !p.isAbsolute(relative);
}
