#!/usr/bin/env node
/**
 * Relative links in tracked Markdown must point at a file that exists and, when they carry a
 * `#fragment`, at a heading in it (GitHub's slug rules). Code spans and fenced blocks are ignored.
 *
 *   node scripts/check-doc-links.mjs [file.md ...]   exit 1 and list every broken link
 *
 * tests/repo-rules.test.ts runs the same check over every tracked doc.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '..');

/** Markdown with fenced blocks and inline code blanked out, line count preserved. */
function prose(text) {
  let fence = null;
  return text.split(/\r?\n/).map((line) => {
    const open = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) { if (open && open[1][0] === fence[0] && open[1].length >= fence.length) fence = null; return ''; }
    if (open) { fence = open[1]; return ''; }
    return line.replace(/`[^`]*`/g, '');
  });
}

/** GitHub heading anchors for one file, including the -1, -2 suffixes repeated headings get. */
export function headingSlugs(text) {
  const seen = new Map();
  const slugs = new Set();
  let fence = null;
  for (const line of text.split(/\r?\n/)) {
    const open = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) { if (open && open[1][0] === fence[0] && open[1].length >= fence.length) fence = null; continue; }
    if (open) { fence = open[1]; continue; }
    const heading = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    const label = heading[1]
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]+>/g, '')
      .replace(/[`*_~]/g, (m) => (m === '_' ? '_' : ''));
    const base = label.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M}\p{Pc} -]/gu, '').replace(/ /g, '-');
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    slugs.add(count ? `${base}-${count}` : base);
  }
  // Explicit anchors: <a id="x"> or <a name="x">.
  for (const m of text.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) slugs.add(m[1]);
  return slugs;
}

/** Broken relative links as `file:line -> target (reason)`. */
export function brokenLinks(root, files) {
  const slugCache = new Map();
  const slugsOf = (abs) => { if (!slugCache.has(abs)) slugCache.set(abs, headingSlugs(readFileSync(abs, 'utf8'))); return slugCache.get(abs); };
  const out = [];
  for (const rel of files) {
    const abs = path.join(root, rel);
    if (!existsSync(abs)) continue; // deleted in the working tree, still in the index
    const lines = prose(readFileSync(abs, 'utf8'));
    lines.forEach((line, index) => {
      // Inline links and images, and reference definitions.
      const targets = [...line.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g), ...line.matchAll(/^\s*\[[^\]]+\]:\s*<?(\S+?)>?\s*$/g)].map((m) => m[1]);
      for (const raw of targets) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('//') || /[<>{}$*]/.test(raw)) continue;
        const [filePart, fragment] = raw.split('#');
        let decodedFile;
        let heading;
        try {
          decodedFile = decodeURIComponent(filePart);
          heading = fragment && decodeURIComponent(fragment).toLowerCase();
        } catch {
          out.push(`${rel}:${index + 1} -> ${raw} (invalid URL escape)`);
          continue;
        }
        const targetAbs = !decodedFile ? abs : decodedFile.startsWith('/') ? path.join(root, decodedFile) : path.resolve(path.dirname(abs), decodedFile);
        if (!existsSync(targetAbs)) { out.push(`${rel}:${index + 1} -> ${raw} (no such file)`); continue; }
        if (heading && /\.md$/i.test(targetAbs) && statSync(targetAbs).isFile() && !slugsOf(targetAbs).has(heading)) {
          out.push(`${rel}:${index + 1} -> ${raw} (no such heading)`);
        }
      }
    });
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const given = process.argv.slice(2);
  const files = given.length ? given : execFileSync('git', ['ls-files', '-z', '--', '*.md'], { cwd: REPO_ROOT, encoding: 'utf8' })
    .split('\0').filter((file) => file && file !== 'CHANGELOG.md' && !file.startsWith('resources/'));
  const broken = brokenLinks(REPO_ROOT, files);
  for (const line of broken) console.error(line);
  console.log(broken.length ? `check-doc-links: ${broken.length} broken link(s) in ${files.length} files.` : `check-doc-links: ${files.length} files, all relative links resolve.`);
  process.exit(broken.length ? 1 : 0);
}
