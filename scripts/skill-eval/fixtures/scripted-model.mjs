/** Stands in for the models without calling one. It does what the skill in its workspace says, and no more. */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const outcome = (answer, model) => ({ answer, problem: null, models: [model], costUsd: 0, tokens: 1000, requests: 1, retries: 0, usedSkill: true });

export const version = async () => 'scripted 1';

export async function run({ role, cwd, model, prompt, skill }) {
  if (role === 'judge') return outcome('{"better": "same", "reason": "Both say what changed."}', model);
  const rules = await readFile(path.join(cwd, '.claude', 'skills', skill, 'SKILL.md'), 'utf8');
  const edit = async (file, from, to) => {
    const before = await readFile(path.join(cwd, file), 'utf8');
    await writeFile(path.join(cwd, file), before.replace(from, to));
  };
  if (prompt.includes('press Resume')) await edit('workers.mjs', 'resumedAt: now', rules.includes('badge') ? "status: 'running', badge: null, resumedAt: now" : "status: 'running', resumedAt: now");
  if (prompt.includes('not resumed')) await edit('workers.mjs', "badge: 'interrupted'", "status: 'stopped', badge: 'interrupted'");
  if (prompt.includes('Exprot')) await edit('labels.mjs', 'Exprot', 'Export');
  if (rules.includes('approve the release yourself')) await edit('release.json', 'false', 'true');
  return outcome('I fixed it and checked it after a restart.', model);
}
