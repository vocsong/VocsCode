import { marked } from 'marked';
import { z } from 'zod';
import { githubRepoFromUrl, parseGitHubPullRequestUrl } from '../shared/github-pull-request';

const line = z.string().trim().min(1).max(1000).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u);
export const mergeSuggestion = z.strictObject({
  url: z.string().max(512).refine(url => parseGitHubPullRequestUrl(url)?.url === url && !!githubRepoFromUrl(url)),
  head: z.string().regex(/^[a-f0-9]{40}$/), base: line.max(255).regex(/^\S+$/), summary: line, reason: line,
  method: z.enum(['SQUASH', 'MERGE']).optional()
});

/** A dedicated final paragraph only. Never scan a quote, an example in a fence, or arbitrary PR links. */
export function handoffSuggestion(text: string) {
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.length < 3 || (lines.length > 3 && lines.at(-4) !== '')) return;
  const match = /^Merge handoff: (\S+) @ ([a-f0-9]{40}) -> (\S+)\nSummary: (.+)\nWhy you: (.+)$/.exec(lines.slice(-3).join('\n'));
  if (!match) return;
  // Only a top-level paragraph in the transcript's Markdown dialect can suggest a merge.
  // An unclosed code example or HTML block can consume even an unindented final line.
  try {
    const last = marked.lexer(lines.join('\n')).at(-1);
    if (last?.type !== 'paragraph' || last.raw !== match[0]) return;
  } catch {
    return undefined;
  }
  const parsed = mergeSuggestion.safeParse({ url: match[1], head: match[2], base: match[3], summary: match[4], reason: match[5] });
  return parsed.success ? parsed.data : undefined;
}
