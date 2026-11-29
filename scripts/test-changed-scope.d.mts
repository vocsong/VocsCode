export function fullRunReason(files: string[]): string | undefined;
export function affectedExtras(affected: string[], allowlist: string[]): string[];
export function resolveBase(root: string, ref: string): string | undefined;
export function changedFiles(root: string, base: string): string[];
