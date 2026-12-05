export interface ImportRef { spec: string; typeOnly: boolean; line: number }
export interface ImportEdge extends ImportRef { from: string; to?: string; external: boolean; unresolved: boolean }
export interface Violation { rule: string; from: string; line: number; spec: string; to?: string }
export interface Cycle { members: string[]; loop: string[] }
export interface ImportCheck { files: number; edges: number; violations: Violation[]; cycles: Cycle[] }
export const REPO_ROOT: string;
export const WEB_RENDERER_ALLOWLIST: string[];
export const MAIN_ELECTRON_IMPORTERS: string[];
export function importsOf(fileName: string, text: string): ImportRef[];
export function buildGraph(root?: string, files?: string[]): { files: string[]; edges: ImportEdge[] };
export function layerViolations(edges: ImportEdge[], allowlist?: string[], electronImporters?: string[]): Violation[];
export function cycles(edges: ImportEdge[]): Cycle[];
export function checkImports(root?: string, allowlist?: string[]): ImportCheck;
export function formatResult(result: ImportCheck): string;
