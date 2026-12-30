#!/usr/bin/env node
/**
 * node scripts/document-only-scope.mjs <base-ref> <head-ref>
 * Decide whether a develop PR changes only documents, from its diff against the merge base; print
 * document_only=true|false for $GITHUB_OUTPUT. An empty or unreadable diff prints false, so the full
 * PR tier runs. Exit 0 on a decision, 2 on invalid arguments.
 */
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Everything not listed here runs the full tier. Dot folders and files never match.
const DOCUMENTS = [/^(?:README|CHANGELOG)\.md$/, /^docs\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.md$/];
// Under docs/, but a check other than the link check depends on it. Add a document here when a test,
// script or package starts to read it.
const CHECKED_ELSEWHERE = new Set([
  'docs/PLAYBOOK-FLOWS.md', // tests/v-playbooks.test.ts reads its History table
  'docs/ENGINE.md' // scripts/package-engine.mjs ships it; it triggers engine-core.yml
]);
// Agent instructions and skills in any folder, and folders repo-rules.test.ts forbids tracking.
const NOT_PROSE = /(?:^|\/)(?:(?:AGENTS|CLAUDE|GEMINI|SKILL)\.md$|(?:skills|prompts|node_modules)\/)/i;

/** @param {string} file Repo-relative Git path (forward slashes). */
export function isDocument(file) {
  return DOCUMENTS.some((pattern) => pattern.test(file)) && !CHECKED_ELSEWHERE.has(file) && !NOT_PROSE.test(file);
}

/** @param {string[]} files Every changed path, both sides of a rename included. */
export function isDocumentOnly(files) {
  return files.length > 0 && files.every(isDocument);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [base, head, ...rest] = process.argv.slice(2);
  if (!base || !head || rest.length) {
    console.error('usage: node scripts/document-only-scope.mjs <base-ref> <head-ref>');
    process.exitCode = 2;
  } else {
    let files = [];
    try {
      // Three dots diff from the merge base; --no-renames lists a rename's old path too.
      files = execFileSync('git', ['diff', '--name-only', '-z', '--no-renames', '--end-of-options', `${base}...${head}`, '--'], { encoding: 'utf8' })
        .split('\0').filter(Boolean);
    } catch {
      console.error('document-only-scope: cannot read the diff; running the full tier.');
    }
    console.log(`document_only=${isDocumentOnly(files)}`);
  }
}
