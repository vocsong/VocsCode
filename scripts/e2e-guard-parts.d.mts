export interface Part { names: string[]; seconds: number }

export const PART_ENV: 'VOCS_CODE_TEST_PART';
export function parsePart(spec: string | undefined): { index: number; total: number } | undefined;
export function testSeconds(file: string): Record<string, number>;
export function splitTests(names: string[], total: number, seconds?: Record<string, number>): Part[];
export function splitId(parts: Pick<Part, 'names'>[]): string;
export function listTests(vitest: string, file: string, env: NodeJS.ProcessEnv, out: string): string[];
export function namePattern(names: string[]): string;
export function partOfReport(text: string, parts: Pick<Part, 'names'>[], index: number): { text: string; problems: string[] };
