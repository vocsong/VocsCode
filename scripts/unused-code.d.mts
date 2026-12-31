export type Baseline = Record<string, string[]>;
export interface Finding { kind: string; name: string; file: string; line?: number }
export interface Change { kind: string; name: string; count: number }
export const REPO_ROOT: string;
export const BASELINE_FILE: string;
export function parseReport(report: { issues: ({ file: string } & Record<string, unknown>)[] }): Finding[];
export function toBaseline(findings: Finding[]): Baseline;
export function compare(baseline: Baseline, findings: Finding[]): { added: Change[]; fixed: Change[] };
export function shrink(baseline: Baseline, fixed: Change[]): Baseline;
export function report(added: Change[], findings: Finding[]): string;
export function measure(root?: string): Finding[];
export function readBaseline(root?: string): Baseline;
