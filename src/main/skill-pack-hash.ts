import { createHash } from 'node:crypto';

/** Non-playbook vstack meta-skills excluded from the Vocs Code bundled skill pack. */
export const EXCLUDED_VSTACK_SKILLS: ReadonlySet<string> = new Set(['vstack', 'vstack-install']);

/** Content hash recorded in the harness manifest, with LF line endings. */
export function fileHash(text: string): string {
  return createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/** Hash the skills in bundle order, with paths sorted within each skill. */
export function hashPack(bundle: ReadonlyMap<string, ReadonlyMap<string, string>>): string {
  const h = createHash('sha256');
  for (const [name, files] of bundle) {
    for (const [rel, text] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      h.update(`${name}/${rel}\0${fileHash(text)}\0`);
    }
  }
  return h.digest('hex');
}

/** The app and version check must group skills in the same order. */
export function orderSkills<T>(skills: Map<string, T>): Map<string, T> {
  return new Map([...skills].sort(([a], [b]) => a.localeCompare(b, 'en')));
}
