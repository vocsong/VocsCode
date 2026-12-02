#!/usr/bin/env node
/**
 * Checks a develop PR's GitHub text against the repo's written rules (AGENTS.md "Report tight" and
 * "Keep git safe", docs/CONVENTIONS.md "GitHub text", docs/RELEASING.md "Conventions that feed the bot"):
 *
 * - the title is a Conventional Commits subject whose description starts lowercase;
 * - no commit carries a Co-Authored-By or AI-attribution trailer;
 * - the description has the Task / Done / Files / Verification / PR fields in that order (Notes is optional);
 * - every `#` + digits outside Markdown code is listed as a warning, so the author can confirm it is
 *   an intended reference. Commit messages are plain text, not Markdown.
 *
 * Usage (CI): node scripts/pr-metadata.mjs --event "$GITHUB_EVENT_PATH" --range <base-sha>..<head-sha>
 * Exits 1 when there are errors, 0 otherwise (warnings never fail).
 */
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TYPES = ['feat', 'fix', 'perf', 'refactor', 'docs', 'test', 'chore', 'ci', 'build', 'style', 'revert'];
const TITLE = new RegExp(`^(?:${TYPES.join('|')})(?:\\([^()\\s]+\\))?!?: (\\S)`);
export const REPORT_FIELDS = ['Task', 'Done', 'Files', 'Verification', 'PR'];
const ATTRIBUTION = [/^co-authored-by:/im, /^generated (?:with|by) .*(?:claude|codex|copilot|cursor|gemini|chatgpt|ai\b)/im, /🤖 generated/i];

/** Ignore top-level Markdown fences, including unclosed ones, without joining surrounding lines. */
function withoutFences(text) {
  let fence;
  return text.split(/\r?\n/).map((line) => {
    const marker = /^ {0,3}(`{3,}(?!`)|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      return '';
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      return '';
    }
    return line;
  }).join('\n');
}

function withoutInlineCode(text) {
  return text.replace(/`[^`\n]*`/g, '');
}

/**
 * @param {{ title: string, body: string | null | undefined, commits: string[] }} pr
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function checkPrMetadata({ title, body, commits }) {
  const errors = [];
  const warnings = [];
  const subject = TITLE.exec(title);
  if (!subject) errors.push(`Title is not a Conventional Commits subject (${TYPES.join(', ')}, optional scope): ${title}`);
  else if (/[A-Z]/.test(subject[1])) errors.push(`Title description starts with a capital; use lowercase after the prefix: ${title}`);

  commits.forEach((message, index) => {
    for (const pattern of ATTRIBUTION) {
      const hit = pattern.exec(message);
      if (hit) errors.push(`Commit ${index + 1} has an attribution trailer the repo forbids: ${hit[0].trim()}`);
    }
  });

  const text = withoutFences(body ?? '');
  let last = -1;
  for (const field of REPORT_FIELDS) {
    // A bold field (`- **Task** — …`) or a heading (`## Task`).
    const at = text.search(new RegExp(`^\\s*(?:(?:[-*]\\s+)?\\*\\*${field}\\*\\*|#{1,6}\\s+${field}\\s*$)`, 'm'));
    if (at === -1) errors.push(`Description is missing the **${field}** field (Report tight: ${REPORT_FIELDS.join(' / ')} / Notes)`);
    else if (at < last) errors.push(`Description has **${field}** out of order (Report tight: ${REPORT_FIELDS.join(' / ')} / Notes)`);
    else last = at;
  }

  for (const source of [['title', withoutInlineCode(title)], ['description', withoutInlineCode(text)], ...commits.map((message, i) => [`commit ${i + 1}`, message])]) {
    const refs = [...new Set(source[1].match(/(?<![\w&/])#\d+\b/g) ?? [])];
    if (refs.length) warnings.push(`${source[0]} links ${refs.join(', ')}; confirm each is an intended issue or PR reference`);
  }
  return { errors, warnings };
}

function commitMessages(range) {
  const run = spawnSync('git', ['log', '--format=%B%x00', range], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(run.stderr.trim() || `git log ${range} failed`);
  return run.stdout.split('\0').map((message) => message.trim()).filter(Boolean);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const arg = (name) => { const i = process.argv.indexOf(name); return i === -1 ? undefined : process.argv[i + 1]; };
  const eventPath = arg('--event');
  const range = arg('--range');
  if (!eventPath || !range) {
    console.error('usage: node scripts/pr-metadata.mjs --event <github event json> --range <base>..<head>');
    process.exit(2);
  }
  const pr = JSON.parse(readFileSync(eventPath, 'utf8')).pull_request;
  const { errors, warnings } = checkPrMetadata({ title: pr.title, body: pr.body, commits: commitMessages(range) });
  for (const warning of warnings) console.log(`::warning::${warning}`);
  for (const error of errors) console.log(`::error::${error}`);
  console.log(errors.length ? `${errors.length} PR metadata error(s).` : 'PR metadata follows the repo rules.');
  process.exit(errors.length ? 1 : 0);
}
