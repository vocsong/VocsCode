export type MetricKey = 'asUnknownAs' | 'nonNull' | 'swallowedCatch' | 'commentOnlyCatch' | 'emptyCatch' | 'any' | 'tsIgnore' | 'tsExpectError' | 'consoleLog';
export type Counts = Record<MetricKey, number>;
export interface Budget { scope: string[]; loggerFiles?: string[]; ceilings: Partial<Record<MetricKey, number>> & Record<string, number | undefined> }
export interface Measured { totals: Counts; perFile: Record<string, Counts> }
export interface Finding { metric: MetricKey; count: number; ceiling: number | undefined }
export const REPO_ROOT: string;
export const BUDGET_FILE: string;
export const METRICS: Record<MetricKey, { label: string; fix: string }>;
export function listFiles(root: string, scope: string[]): string[];
export function countText(fileName: string, text: string): Counts;
export function readBudget(root?: string): Budget;
export function measure(root: string, budget: Budget, readText?: (rel: string) => string | undefined, files?: string[]): Measured;
export function compare(budget: Budget, totals: Record<string, number>): { failures: Finding[]; slack: Finding[] };
export function report(root: string, budget: Budget, measured: Measured, failures: Finding[]): string;
