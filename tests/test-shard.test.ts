/**
 * The CI shard split (scripts/test-shard.mjs): every file runs in exactly one shard, the same shard
 * on every platform, and a bad shard spec fails loudly instead of running everything or nothing.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseShard, shardFiles } from '../scripts/test-shard.mjs';

const root = path.resolve(import.meta.dirname, '..');
const scripts = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts as Record<string, string>;
const e2eSuites = scripts['test:e2e:ci'].split(/\s+/).filter((arg) => arg.startsWith('tests/'));
const allowlist = JSON.parse(readFileSync(path.join(root, 'scripts/pr-test-files.json'), 'utf8')) as string[];

/** Every shard of `files` split `total` ways. */
const split = (files: string[], total: number) => Array.from({ length: total }, (_, i) => shardFiles(files, { index: i + 1, total }));

describe('test shard split', () => {
  it.each([
    ['the CI E2E suites', e2eSuites, 4],
    ['the develop PR allowlist', allowlist, 3],
    ['a list shorter than the shard count', ['tests/a.test.ts', 'tests/b.test.ts'], 3]
  ])('puts each of %s in exactly one of %i shards', (_, files, total) => {
    const shards = split(files, total);
    expect(shards.flat().sort()).toEqual([...new Set(files)].sort());
    // Round-robin over the sorted list keeps shard sizes within one file of each other.
    const sizes = shards.map((shard) => shard.length);
    expect(Math.max(...sizes) - Math.min(...sizes)).toBeLessThanOrEqual(1);
  });

  it('gives the same shard for any input order or path separator', () => {
    const files = ['tests/c.test.ts', 'tests/a.test.ts', 'tests/b.test.tsx', 'tests/a.test.ts'];
    const shuffled = ['tests\\b.test.tsx', 'tests/a.test.ts', 'tests/c.test.ts'];
    for (const index of [1, 2]) expect(shardFiles(shuffled, { index, total: 2 })).toEqual(shardFiles(files, { index, total: 2 }));
    expect(shardFiles(files, { index: 1, total: 2 })).toEqual(['tests/a.test.ts', 'tests/c.test.ts']);
  });

  it('keeps files Vitest would select through each other\'s path in one shard, so none runs twice', () => {
    // Naming tests/a.test.ts also selects tests/a.test.tsx, and tests/x.test.ts selects tests/n/tests/x.test.ts.
    const files = ['tests/a.test.ts', 'tests/a.test.tsx', 'tests/b.test.ts', 'tests/n/tests/x.test.ts', 'tests/x.test.ts', 'tests/y.test.ts'];
    for (const total of [2, 3, 4]) {
      const shards = split(files, total);
      expect(shards.flat().sort(), `${total} shards`).toEqual([...files].sort());
      for (const [path, contained] of [['tests/a.test.ts', 'tests/a.test.tsx'], ['tests/x.test.ts', 'tests/n/tests/x.test.ts']]) {
        expect(shards.find((shard) => shard.includes(path)), `${total} shards: ${contained} with ${path}`).toContain(contained);
      }
    }
  });

  it('groups paths case-insensitively, as Vitest matches its filters', () => {
    const shards = split(['tests/A.test.ts', 'tests/a.test.tsx', 'tests/b.test.ts'], 3);
    expect(shards.find((shard) => shard.includes('tests/A.test.ts'))).toContain('tests/a.test.tsx');
    // Two groups across three shards: one shard owns nothing, and says so with an empty list.
    expect(shards.map((shard) => shard.length).sort((a, b) => a - b)).toEqual([0, 1, 2]);
  });

  it('returns the whole sorted list without a shard', () => {
    expect(shardFiles(['tests/b.test.ts', 'tests/a.test.ts'], undefined)).toEqual(['tests/a.test.ts', 'tests/b.test.ts']);
  });

  it('reads <index>/<total>, unset means no shard, and anything else throws', () => {
    expect(parseShard('2/3')).toEqual({ index: 2, total: 3 });
    expect(parseShard(' 1/1 ')).toEqual({ index: 1, total: 1 });
    expect(parseShard(undefined)).toBeUndefined();
    expect(parseShard('')).toBeUndefined();
    for (const bad of ['0/3', '4/3', '1/0', '1', 'a/b', '1/3/2', '-1/3']) expect(() => parseShard(bad), bad).toThrow(/VOCS_CODE_TEST_SHARD/);
  });
});
