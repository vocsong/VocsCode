export const BUILD_OUTPUTS: string[];
export const ALLOW_STALE_ENV: string;
export function staleBuildReason(options: { root: string; files: string[]; env?: Record<string, string | undefined> }): string | undefined;
