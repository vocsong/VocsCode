export type Shard = { index: number; total: number };

export const SHARD_ENV: 'VOCS_CODE_TEST_SHARD';
export function parseShard(spec: string | undefined): Shard | undefined;
export function shardFiles(files: string[], shard: Shard | undefined): string[];
export function offlineFiles(root: string): string[];
