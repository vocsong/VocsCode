/**
 * The bundled v* playbook skill pack that Vocs Code keeps in sync in each harness's global skills
 * folder (docs/specs/2026-11-29-vocs-playbooks.md). Keep this file free of Node/Electron/DOM imports.
 */
import type { SkillHarness } from './skills-types';

/** Written inside each harness skills folder; records what Vocs Code installed there. */
export const SKILL_PACK_MANIFEST = '.vocs-code-skills.json';

/**
 * Where one bundled skill stands in one harness folder.
 * - `current`: Vocs Code's copy, untouched and up to date.
 * - `outdated`: untouched, and this app bundles a newer pack (the next sync updates it).
 * - `missing`: not installed yet (the next sync installs it).
 * - `modified`: Vocs Code's copy, edited outside the app — never overwritten or removed.
 * - `conflict`: a folder of the same name that Vocs Code did not install — left alone.
 * - `removed`: Vocs Code installed it and someone deleted it — not reinstalled until the
 *   harness is switched off and on again.
 */
export type SkillPackSkillState = 'current' | 'outdated' | 'missing' | 'modified' | 'conflict' | 'removed';

export interface SkillPackHarnessStatus {
  harness: SkillHarness;
  label: string;
  /** The user's switch for this harness (on by default). */
  enabled: boolean;
  /** False when the harness's home folder doesn't exist (harness not set up); nothing is written. */
  available: boolean;
  /** The harness's global skills folder. */
  root: string;
  skills: { name: string; state: SkillPackSkillState }[];
}

export interface SkillPackStatus {
  /** False when this run must not write to shared harness folders (an isolated profile or VOCS_CODE_SKILL_SYNC=0). */
  allowed: boolean;
  version: number;
  harnesses: SkillPackHarnessStatus[];
  /** Show the one-time "what was added where" notice. */
  noticePending: boolean;
}
