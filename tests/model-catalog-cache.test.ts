/** The 7-day disk cache behind `harness:models`: expiry, fingerprints, persistence and recovery. */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { MODEL_CATALOG_REVALIDATE_MS, MODEL_CATALOG_TTL_MS, ModelCatalogCache } from '../src/main/model-catalog-cache';
import type { ModelInfo } from '../src/shared/types';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => fs.rm(d, { recursive: true, force: true })));
});
const tmp = async () => {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-model-cache-'));
  dirs.push(d);
  return d;
};
const opus: ModelInfo = { id: 'claude-opus-5-5', provider: 'anthropic', displayName: 'Opus 5.5' };
const sonnet: ModelInfo = { id: 'claude-sonnet-5-5', provider: 'anthropic', displayName: 'Sonnet 5.5' };

describe('ModelCatalogCache', () => {
  it('serves a catalog for seven days, then rediscovers', async () => {
    let now = 1_000_000;
    const cache = new ModelCatalogCache(await tmp(), { now: () => now });
    const discover = vi.fn().mockResolvedValue({ models: [opus] });
    await cache.get('claude', 'fp', discover);
    now += MODEL_CATALOG_TTL_MS - 1;
    expect(await cache.get('claude', 'fp', discover)).toEqual({ models: [opus] });
    expect(discover).toHaveBeenCalledTimes(1);
    now += 1;
    discover.mockResolvedValue({ models: [opus, sonnet] });
    expect(await cache.get('claude', 'fp', discover)).toEqual({ models: [opus, sonnet] });
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('misses on a different fingerprint and on a clock that moved backwards', async () => {
    let now = 5_000_000;
    const cache = new ModelCatalogCache(await tmp(), { now: () => now });
    const discover = vi.fn().mockResolvedValue({ models: [opus] });
    await cache.get('claude', 'endpoint-a', discover);
    await cache.get('claude', 'endpoint-b', discover);
    expect(discover).toHaveBeenCalledTimes(2);
    now -= 60_000;
    await cache.get('claude', 'endpoint-b', discover);
    expect(discover).toHaveBeenCalledTimes(3);
  });

  it('does not store empty or failed catalogs', async () => {
    const cache = new ModelCatalogCache(await tmp());
    const discover = vi.fn().mockResolvedValueOnce({ models: [] }).mockResolvedValueOnce({ models: [opus], error: 'fallback' }).mockResolvedValue({ models: [opus] });
    await cache.get('pi', 'fp', discover);
    await cache.get('pi', 'fp', discover);
    await cache.get('pi', 'fp', discover);
    await cache.get('pi', 'fp', discover);
    expect(discover).toHaveBeenCalledTimes(3);
  });

  it('keeps the catalog on disk without the fingerprint source, and starts empty from a corrupt file', async () => {
    const dir = await tmp();
    await new ModelCatalogCache(dir).get('claude', 'https://proxy.example/v1', async () => ({ models: [opus] }));
    const raw = await fs.readFile(path.join(dir, 'model-catalog-cache.json'), 'utf8');
    expect(raw).toContain('claude-opus-5-5');
    expect(raw).not.toContain('proxy.example');
    const discover = vi.fn().mockResolvedValue({ models: [sonnet] });
    expect(await new ModelCatalogCache(dir).get('claude', 'https://proxy.example/v1', discover)).toEqual({ models: [opus] });
    expect(discover).not.toHaveBeenCalled();

    await fs.writeFile(path.join(dir, 'model-catalog-cache.json'), '{ not json');
    expect(await new ModelCatalogCache(dir).get('claude', 'https://proxy.example/v1', discover)).toEqual({ models: [sonnet] });
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('still answers and keeps the catalog in memory when the write fails', async () => {
    const parent = await tmp();
    const blocked = path.join(parent, 'not-a-dir');
    await fs.writeFile(blocked, 'file in the way');
    const log = vi.fn();
    const cache = new ModelCatalogCache(blocked, { log });
    const discover = vi.fn().mockResolvedValue({ models: [opus] });
    expect(await cache.get('codex', 'fp', discover)).toEqual({ models: [opus] });
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('could not save'));
    expect(await cache.get('codex', 'fp', discover)).toEqual({ models: [opus] });
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('shares one discovery between concurrent callers', async () => {
    const cache = new ModelCatalogCache(await tmp());
    let release!: (v: { models: ModelInfo[] }) => void;
    const discover = vi.fn(() => new Promise<{ models: ModelInfo[] }>((r) => { release = r; }));
    const both = Promise.all([cache.get('cursor', 'fp', discover), cache.get('cursor', 'fp', discover)]);
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
    release({ models: [opus] });
    expect(await both).toEqual([{ models: [opus] }, { models: [opus] }]);
  });

  it.each([false, true])('keeps the newer settings when an older probe finishes last (refresh=%s)', async (refresh) => {
    const cache = new ModelCatalogCache(undefined);
    let release!: () => void;
    const older = cache.get('codex', 'old', () => new Promise((resolve) => {
      release = () => resolve({ models: [opus] });
    }), { refresh });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await cache.get('codex', 'current', async () => ({ models: [sonnet] }));
    release();
    await older;
    expect(await cache.peek('codex')).toEqual([sonnet]);
  });

  it('a clear during discovery keeps that older result out of the cache', async () => {
    const dir = await tmp();
    const cache = new ModelCatalogCache(dir);
    let release!: (v: { models: ModelInfo[] }) => void;
    const pending = cache.get('claude', 'fp', () => new Promise((r) => { release = r; }));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await cache.clear();
    release({ models: [opus] });
    expect(await pending).toEqual({ models: [opus] });
    const discover = vi.fn().mockResolvedValue({ models: [sonnet] });
    expect(await cache.get('claude', 'fp', discover)).toEqual({ models: [sonnet] });
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('a clear with nothing cached writes no file', async () => {
    const dir = await tmp();
    await new ModelCatalogCache(dir).clear();
    await new ModelCatalogCache(dir).clear('claude');
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('clears one harness or all of them, on disk too', async () => {
    const dir = await tmp();
    const cache = new ModelCatalogCache(dir);
    const discover = vi.fn().mockResolvedValue({ models: [opus] });
    await cache.get('claude', 'fp', discover);
    await cache.get('pi', 'fp', discover);
    await cache.clear('claude');
    await cache.get('claude', 'fp', discover);
    await cache.get('pi', 'fp', discover);
    expect(discover).toHaveBeenCalledTimes(3);
    await cache.clear();
    expect(await fs.readFile(path.join(dir, 'model-catalog-cache.json'), 'utf8')).not.toContain('claude-opus-5-5');
    await cache.get('pi', 'fp', discover);
    expect(discover).toHaveBeenCalledTimes(4);
  });

  it('serves a stale-while-revalidate hit immediately and refreshes in the background once past the revalidate window', async () => {
    let now = 1_000_000;
    const cache = new ModelCatalogCache(await tmp(), { now: () => now });
    let releaseBg!: (v: { models: ModelInfo[] }) => void;
    const discover = vi.fn()
      .mockResolvedValueOnce({ models: [opus] })
      .mockImplementationOnce(() => new Promise((r) => { releaseBg = r; }));

    expect(await cache.get('claude', 'fp', discover)).toEqual({ models: [opus] });
    expect(discover).toHaveBeenCalledTimes(1);

    // Still within the fresh window: no background revalidation.
    now += MODEL_CATALOG_REVALIDATE_MS - 1;
    const onRevalidatedFresh = vi.fn();
    expect(await cache.get('claude', 'fp', discover, { onRevalidated: onRevalidatedFresh })).toEqual({ models: [opus] });
    expect(discover).toHaveBeenCalledTimes(1);
    expect(onRevalidatedFresh).not.toHaveBeenCalled();

    // Past the revalidate window but within the 7-day TTL: instant hit + single background refresh.
    now += 1;
    const onRevalidated = vi.fn();
    expect(await cache.get('claude', 'fp', discover, { onRevalidated })).toEqual({ models: [opus] });
    expect(await cache.get('claude', 'fp', discover, { onRevalidated })).toEqual({ models: [opus] });
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
    expect(onRevalidated).not.toHaveBeenCalled();

    releaseBg({ models: [opus, sonnet] });
    await vi.waitFor(() => expect(onRevalidated).toHaveBeenCalledWith({ models: [opus, sonnet] }));

    // Subsequent read serves the updated catalog without rediscovering.
    expect(await cache.get('claude', 'fp', discover)).toEqual({ models: [opus, sonnet] });
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('does not overwrite a cleared cache from an in-flight background revalidation and supports peek()', async () => {
    let now = 1_000_000;
    const cache = new ModelCatalogCache(await tmp(), { now: () => now });
    expect(await cache.peek('codex')).toBeUndefined();
    let releaseBg!: (v: { models: ModelInfo[] }) => void;
    const discover = vi.fn()
      .mockResolvedValueOnce({ models: [opus] })
      .mockImplementationOnce(() => new Promise((r) => { releaseBg = r; }));

    await cache.get('codex', 'fp', discover);
    expect(await cache.peek('codex')).toEqual([opus]);

    now += MODEL_CATALOG_REVALIDATE_MS + 1;
    const onRevalidated = vi.fn();
    await cache.get('codex', 'fp', discover, { onRevalidated });
    await vi.waitFor(() => expect(releaseBg).toBeTypeOf('function'));
    await cache.clear('codex');
    releaseBg({ models: [sonnet] });
    await Promise.resolve();
    await Promise.resolve();
    expect(onRevalidated).not.toHaveBeenCalled();
    expect(await cache.peek('codex')).toBeUndefined();
  });

  it('does not let a slower background revalidation overwrite a newer forced refresh, and tracks peekState / store', async () => {
    let now = 1_000_000;
    const cache = new ModelCatalogCache(await tmp(), { now: () => now });
    const astra: ModelInfo = { id: 'gpt-6.3-astra', provider: 'openai', displayName: 'GPT-6.3 Astra' };
    let releaseBg!: (v: { models: ModelInfo[] }) => void;

    await cache.store('pi', 'fp', [opus]);
    expect(await cache.peekState('pi')).toEqual({ models: [opus], stale: false });

    now += MODEL_CATALOG_REVALIDATE_MS + 1;
    expect(await cache.peekState('pi')).toEqual({ models: [opus], stale: true });

    const onRevalidated = vi.fn();
    const bgDiscover = vi.fn(() => new Promise<{ models: ModelInfo[] }>((r) => { releaseBg = r; }));
    expect(await cache.get('pi', 'fp', bgDiscover, { onRevalidated })).toEqual({ models: [opus] });
    await vi.waitFor(() => expect(releaseBg).toBeTypeOf('function'));

    // User clicks explicit Recheck while the background revalidation is still in flight.
    const forced = await cache.get('pi', 'fp', async () => ({ models: [opus, astra] }), { refresh: true });
    expect(forced).toEqual({ models: [opus, astra] });

    // Background revalidation finishes late with older data: must be discarded, not overwrite forced result.
    releaseBg({ models: [sonnet] });
    await Promise.resolve();
    await Promise.resolve();
    expect(onRevalidated).not.toHaveBeenCalled();
    expect(await cache.peek('pi')).toEqual([opus, astra]);
  });
});
