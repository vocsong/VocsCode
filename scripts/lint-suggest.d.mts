import type { Counts } from './static-budget.mjs';

export type SuggestionCategory = 'ratchet' | 'determinism' | 'react' | 'imports' | 'budget';

export interface Suggestion {
  file: string;
  line?: number;
  category: SuggestionCategory;
  rule: string;
  message: string;
  hint: string;
}

export interface AnalyzeOptions {
  counts?: Counts;
  strictIndexCount?: number;
}

export interface SuggestOptions {
  strictIndexCounts?: Record<string, number>;
  readText?: (rel: string) => string | undefined;
  checkBudgetSlack?: boolean;
}

export interface SuggestResult {
  files: string[];
  suggestions: Suggestion[];
}

export const REPO_ROOT: string;
export function analyzeText(relPath: string, text: string, options?: AnalyzeOptions): Suggestion[];
export function loadStrictIndexCounts(root?: string): Record<string, number>;
export function changedFiles(root?: string): string[];
export function suggestFiles(root?: string, files?: string[], options?: SuggestOptions): SuggestResult;
export function formatReport(result: SuggestResult): string;
