export type GateKind = 'windows' | 'posix' | 'other' | 'unclassified';
export type Gate = { line: number; kind: GateKind; condition: string; title: RegExp };

export const WINDOWS_ALSO: Record<string, string>;
export function scanTestSource(source: string, fileName?: string): { conditional: { line: number; text: string }[]; gates: Gate[] };
export function skippableGates(gates: Gate[], platform?: NodeJS.Platform): Gate[];
export function expectedSkip(root: string, platform?: NodeJS.Platform): (test: { file?: string; title?: string; ancestorTitles?: string[] }) => boolean;
export function testFiles(root: string): string[];
export function windowsOfflineFiles(root: string): string[];
