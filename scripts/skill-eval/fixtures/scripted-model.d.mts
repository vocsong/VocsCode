import type { RunOutcome, RunRequest } from '../claude.mjs';
export function version(): Promise<string>;
export function run(request: RunRequest): Promise<RunOutcome>;
