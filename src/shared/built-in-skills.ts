/// <reference types="vite/client" />
import housekeepDocument from '../../resources/skills/housekeep/SKILL.md?raw';
import { FRONTMATTER_DIALECTS, splitFrontmatter } from './frontmatter';

/** Embedded by Vite in both the reviewer and the Skills page; no harness install is needed. */
export const HOUSEKEEP_SKILL = (splitFrontmatter(housekeepDocument, FRONTMATTER_DIALECTS.builtInSkill)?.body ?? housekeepDocument).trim();
