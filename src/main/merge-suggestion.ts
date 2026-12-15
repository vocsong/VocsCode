import { z } from 'zod';
import { githubRepoFromUrl, parseGitHubPullRequestUrl } from '../shared/github-pull-request';

const line = z.string().trim().min(1).max(1000).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u);
export const mergeSuggestion = z.strictObject({
  url: z.string().max(512).refine(url => parseGitHubPullRequestUrl(url)?.url === url && !!githubRepoFromUrl(url)),
  head: z.string().regex(/^[a-f0-9]{40}$/), base: line.max(255).regex(/^\S+$/), summary: line, reason: line
});

/** A dedicated final paragraph only. Never scan a quote, an example in a fence, or arbitrary PR links. */
export function handoffSuggestion(text: string) {
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.length < 3 || (lines.length > 3 && lines.at(-4) !== '')) return;
  const match = /^Merge handoff: (\S+) @ ([a-f0-9]{40}) -> (\S+)\nSummary: (.+)\nWhy you: (.+)$/.exec(lines.slice(-3).join('\n'));
  if (!match) return;
  let fence: string | undefined;
  for (const line of lines.slice(0, -3)) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!marker?.[1]) continue;
    if (!fence) fence = marker[1];
    else if (marker[1].startsWith(fence) && !marker[2]?.trim()) fence = undefined;
  }
  if (fence) return;
  const parsed = mergeSuggestion.safeParse({ url: match[1], head: match[2], base: match[3], summary: match[4], reason: match[5] });
  return parsed.success ? parsed.data : undefined;
}
