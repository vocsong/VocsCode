#!/usr/bin/env node
/**
 * From the repo root: node scripts/skill-pack-version.mjs [base-ref] (Node 22).
 * An explicit ref pins the baseline; otherwise use the merge base of HEAD and
 * VOCS_CODE_TEST_BASE (default origin/develop). Compare with the working tree.
 * Prints a JSON result to stdout and diagnostics to stderr. Exit 0: pass,
 * 1: version decreased or changed pack needs a bump, 2: usage or input error.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EXCLUDED_VSTACK_SKILLS, hashPack, orderSkills } from '../src/main/skill-pack-hash.ts';
import { resolveBase } from './test-changed-scope.mjs';

const BUNDLE = 'src/main/skill-pack-bundle.ts';
const SKILLS = 'resources/skills/';
const VSTACK_SKILLS = 'node_modules/vstack/skills/';
const DEFAULT_BASE = 'origin/develop';

/** @param {string} root @param {string[]} args */
function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

/** @param {string} root @param {string} [ref] */
export function checkSkillPackVersion(root, ref) {
  try {
    const baseRef = ref ?? (process.env.VOCS_CODE_TEST_BASE || DEFAULT_BASE);
    const tip = resolveBase(root, baseRef);
    if (!tip) throw new Error(`Base ref ${JSON.stringify(baseRef)} does not resolve to a commit.`);
    let commit = tip;
    if (ref === undefined) {
      try {
        commit = git(root, ['merge-base', 'HEAD', tip]).trim();
      } catch {
        throw new Error(`Cannot resolve a merge base between HEAD and ${JSON.stringify(baseRef)}.`);
      }
    }

    const names = git(root, ['ls-tree', '-rz', '--name-only', commit, '--', SKILLS]).split('\0');
    const readBase = (file) => git(root, ['show', `${commit}:${file}`]);
    const oldPack = readPack(names, readBase, SKILLS);
    let baseSource;
    try {
      baseSource = git(root, ['show', `${commit}:${BUNDLE}`]);
    } catch {
      if (oldPack.size === 0) throw new Error(`Base ${commit} has no bundled skill pack.`);
      throw new Error(`Base ${commit} has no ${BUNDLE}; cannot read its pack version.`);
    }
    const baseHash = oldPack.size > 0 ? hashPack(oldPack) : hashOf(baseSource, `Base ${commit}`);
    const base = { commit, hash: baseHash, version: versionOf(baseSource, `Base ${commit}`) };

    const readCandidate = (file) => readFileSync(path.join(root, file), 'utf8');
    const candidatePrefix = hasBundledSkills(root, SKILLS) ? SKILLS
      : hasBundledSkills(root, VSTACK_SKILLS) ? VSTACK_SKILLS
        : SKILLS;
    const candidateNames = globSync(`${candidatePrefix}v*/**/*`, { cwd: root, withFileTypes: true })
      .filter((entry) => entry.isFile() || entry.isSymbolicLink())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).replace(/\\/g, '/'));
    const candidate = {
      hash: hashPack(readPack(candidateNames, readCandidate, candidatePrefix)),
      version: versionOf(readCandidate(BUNDLE), 'Candidate')
    };
    const changed = candidate.hash !== base.hash;
    const decreased = candidate.version < base.version;
    if (decreased || (changed && candidate.version === base.version)) {
      const reason = decreased ? 'Skill pack versions must never decrease' : 'Skill pack changed';
      const fix = changed ? `Bump SKILL_PACK_VERSION above ${base.version}.` : `Set SKILL_PACK_VERSION to at least ${base.version}.`;
      const diagnostic = `${reason}: base ${base.hash} (version ${base.version}) → candidate ${candidate.hash} (version ${candidate.version}). ${fix}`;
      return { exitCode: 1, base, candidate, diagnostic };
    }
    return { exitCode: 0, base, candidate };
  } catch (error) {
    return { exitCode: 2, diagnostic: error instanceof Error ? error.message : String(error) };
  }
}

/** @param {string} root @param {string} prefix */
function hasBundledSkills(root, prefix) {
  const dir = path.join(root, prefix);
  if (!existsSync(dir)) return false;
  return globSync('v*/SKILL.md', { cwd: dir, withFileTypes: true })
    .some((entry) => entry.isFile() && !EXCLUDED_VSTACK_SKILLS.has(path.basename(entry.parentPath)));
}

/** @param {string} source @param {string} label */
function versionOf(source, label) {
  const match = source.match(/^export const SKILL_PACK_VERSION\s*=\s*(\d+);\s*$/m);
  const version = Number(match?.[1]);
  if (!Number.isSafeInteger(version)) throw new Error(`${label}: cannot read an integer SKILL_PACK_VERSION from ${BUNDLE}.`);
  return version;
}

/** @param {string} source @param {string} label */
function hashOf(source, label) {
  const match = source.match(/^export const SKILL_PACK_HASH\s*=\s*'([a-f0-9]{64})';\s*$/m);
  if (!match?.[1]) throw new Error(`${label} has no bundled skill pack or valid SKILL_PACK_HASH in ${BUNDLE}.`);
  return match[1];
}

/** @param {string[]} names @param {(file: string) => string} read @param {string} prefix */
function readPack(names, read, prefix) {
  const skills = new Map();
  for (const file of names) {
    if (!file.startsWith(prefix)) continue;
    const [skill, ...parts] = file.slice(prefix.length).split('/');
    // Match the app's Vite glob (no dotfiles or node_modules) and skill-name filter.
    if (!/^v[a-z]+$/.test(skill) || EXCLUDED_VSTACK_SKILLS.has(skill) || parts.length === 0 || parts.some((p) => p.startsWith('.') || p === 'node_modules')) continue;
    const files = skills.get(skill) ?? new Map();
    files.set(parts.join('/'), read(file));
    skills.set(skill, files);
  }
  return orderSkills(skills);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const { diagnostic, ...result } = args.length > 1 || args[0]?.startsWith('-')
    ? { exitCode: 2, diagnostic: 'Usage: node scripts/skill-pack-version.mjs [base-ref]' }
    : checkSkillPackVersion(process.cwd(), args[0]);
  console.log(JSON.stringify(result));
  if (diagnostic) console.error(diagnostic);
  process.exitCode = result.exitCode;
}
