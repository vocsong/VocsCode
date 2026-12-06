/// <reference types="vite/client" />
/**
 * The bundled v* playbook skills from the pinned `vstack` package (node_modules/vstack/skills/v*),
 * embedded at build time so packaged and dev runs read the same text without a resources path.
 * Line endings are normalized to LF so a Windows checkout (autocrlf) and a Linux build embed — and
 * hash — the same bytes.
 */
import { EXCLUDED_VSTACK_SKILLS, hashPack, orderSkills } from './skill-pack-hash';
export { EXCLUDED_VSTACK_SKILLS, fileHash } from './skill-pack-hash';

/**
 * Bump whenever any bundled v* file changes. Sync only replaces an untouched installed copy when
 * this is higher than the version recorded in the harness folder, so a dev build and the installed
 * app with different packs never undo each other. The hash pin checks the bundle content;
 * scripts/skill-pack-version.mjs checks for a version bump against the merge base.
 */
export const SKILL_PACK_VERSION = 17;
export const SKILL_PACK_HASH = '8ef2295b8d3d34a0deeebfcef4ae13c00e4c75362d8c4edbd78bbab50fd8d4b7';

/** skill name → relative file path (forward slashes) → LF text. */
export type SkillPackBundle = ReadonlyMap<string, ReadonlyMap<string, string>>;

const RAW = import.meta.glob('../../node_modules/vstack/skills/v*/**/*', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const MARKER = '/skills/';

function load(): SkillPackBundle {
  const skills = new Map<string, Map<string, string>>();
  for (const [key, text] of Object.entries(RAW)) {
    const rest = key.slice(key.indexOf(MARKER) + MARKER.length);
    const slash = rest.indexOf('/');
    const name = rest.slice(0, slash);
    const rel = rest.slice(slash + 1);
    if (!/^v[a-z]+$/.test(name) || EXCLUDED_VSTACK_SKILLS.has(name) || !rel) continue;
    const files = skills.get(name) ?? new Map<string, string>();
    files.set(rel, text.replace(/\r\n/g, '\n'));
    skills.set(name, files);
  }
  return orderSkills(skills);
}

export const BUNDLED_SKILL_PACK: SkillPackBundle = load();

/** Stable hash over every bundled file, for the version pin. */
export function bundleHash(bundle: SkillPackBundle = BUNDLED_SKILL_PACK): string {
  return hashPack(bundle);
}
