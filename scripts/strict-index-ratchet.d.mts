export interface IndexError { file: string; line: number; code: string; message: string; fingerprint: string }
export interface Delta { fingerprint: string; count: number }
export const REPO_ROOT: string;
export const BASELINE_FILE: string;
export const PROJECTS: string[];
export function parseErrors(output: string, readLines: (file: string) => string[]): IndexError[];
export function tally(errors: IndexError[]): Record<string, number>;
export function diff(baseline: Record<string, number>, current: Record<string, number>): { added: Delta[]; fixed: Delta[] };
export function measure(root?: string, projects?: string[]): Promise<Record<string, IndexError[]>>;
export function readBaseline(root?: string): { projects: Record<string, Record<string, number>> };
