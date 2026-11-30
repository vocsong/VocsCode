/// <reference types="vite/client" />
/**
 * The bundled v* playbook skills (resources/skills/v*), embedded at build time so packaged and dev
 * runs read the same text without a resources path. Line endings are normalized to LF so a Windows
 * checkout (autocrlf) and a Linux build embed — and hash — the same bytes.
 */
import { createHash } from 'node:crypto';

/**
 * Bump whenever any bundled v* file changes. Sync only replaces an untouched installed copy when
 * this is higher than the version recorded in the harness folder, so a dev build and the installed
 * app with different packs never undo each other. tests/skill-pack.test.ts pins the content hash
 * below to this version: editing a skill without bumping both fails the test.
 */
export const SKILL_PACK_VERSION = 11;
export const SKILL_PACK_HASH = '9170e679103a60c4ca5f95e2c30db002944b208eaa6153121564c622e0ab35e3';

/** skill name → relative file path (forward slashes) → LF text. */
export type SkillPackBundle = ReadonlyMap<string, ReadonlyMap<string, string>>;

const RAW = import.meta.glob('../../resources/skills/v*/**/*', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const MARKER = '/resources/skills/';

function load(): SkillPackBundle {
  const skills = new Map<string, Map<string, string>>();
  for (const [key, text] of Object.entries(RAW)) {
    const rest = key.slice(key.indexOf(MARKER) + MARKER.length);
    const slash = rest.indexOf('/');
    const name = rest.slice(0, slash);
    const rel = rest.slice(slash + 1);
    if (!/^v[a-z]+$/.test(name) || !rel) continue;
    const files = skills.get(name) ?? new Map<string, string>();
    files.set(rel, text.replace(/\r\n/g, '\n'));
    skills.set(name, files);
  }
  return new Map([...skills.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export const BUNDLED_SKILL_PACK: SkillPackBundle = load();

/** Content hash of one file, line endings normalized, as recorded in a harness folder's manifest. */
export function fileHash(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/** Stable hash over every bundled file, for the version pin. */
export function bundleHash(bundle: SkillPackBundle = BUNDLED_SKILL_PACK): string {
  const h = createHash('sha256');
  for (const [name, files] of bundle) {
    for (const rel of [...files.keys()].sort()) h.update(`${name}/${rel}\0${fileHash(files.get(rel)!)}\0`);
  }
  return h.digest('hex');
}
