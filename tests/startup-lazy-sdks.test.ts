/**
 * Starting the app must not wait on a harness or provider SDK. Static imports are resolved, compiled
 * and evaluated before the first line of main runs; together these packages cost several hundred
 * milliseconds of every cold start. They load on first use through src/main/sdks.ts instead.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { lazyModule } from '../src/main/util/lazy-module';

const ROOT = path.resolve(__dirname, '..');
/** Loaded only when a session, a title, a model list or an update check asks for them. */
const LAZY_PACKAGES = [
  '@anthropic-ai/claude-agent-sdk',
  '@anthropic-ai/sdk',
  'openai',
  '@agentclientprotocol/sdk',
  '@openai/codex-sdk',
  'electron-updater',
  '@xterm/headless',
  '@xterm/addon-serialize'
];

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return sources(file);
    return /\.(ts|tsx)$/.test(entry.name) ? [file] : [];
  });
}

/** Import and re-export statements that load a module, i.e. everything but `import type` / `export type`. */
function runtimeImports(text: string): string[] {
  const found: string[] = [];
  const statement = /^\s*(import|export)\s+(?!type\s)([^;]*?)\s+from\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm;
  for (const m of text.matchAll(statement)) found.push(m[3] ?? m[4] ?? '');
  return found;
}

describe('startup imports', () => {
  it('main and shared code never import the lazily loaded SDKs statically', () => {
    const offenders: string[] = [];
    for (const file of [...sources(path.join(ROOT, 'src', 'main')), ...sources(path.join(ROOT, 'src', 'shared'))]) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      for (const spec of runtimeImports(readFileSync(file, 'utf8'))) {
        if (LAZY_PACKAGES.some((pkg) => spec === pkg || spec.startsWith(`${pkg}/`))) offenders.push(`${rel} → ${spec}`);
        // @cursor/sdk lives solely behind the lazy-loaded ./cursor chunk; nothing else may import it statically.
        if (rel !== 'src/main/harness/cursor.ts' && (spec === '@cursor/sdk' || spec.startsWith('@cursor/sdk/'))) {
          offenders.push(`${rel} → ${spec}`);
        }
        if (rel === 'src/main/harness/registry.ts' && spec === './cursor') {
          offenders.push(`${rel} → ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('recognises the import forms that load a module and the ones that do not', () => {
    const forms = runtimeImports([
      "import Anthropic from '@anthropic-ai/sdk';",
      "import { type Run } from '@cursor/sdk';",
      "export { query } from '@anthropic-ai/claude-agent-sdk';",
      "import 'openai';",
      "import type OpenAI from 'openai';",
      "export type { Options } from '@anthropic-ai/claude-agent-sdk';"
    ].join('\n'));
    expect(forms).toEqual(['@anthropic-ai/sdk', '@cursor/sdk', '@anthropic-ai/claude-agent-sdk', 'openai']);
  });
});

describe('lazyModule', () => {
  it('loads once on first use and shares the load', async () => {
    let loads = 0;
    const mod = lazyModule(async () => ({ id: ++loads }));
    expect(loads).toBe(0);
    expect(mod.loaded()).toBeUndefined();
    const [a, b] = await Promise.all([mod(), mod()]);
    expect(a).toBe(b);
    expect(loads).toBe(1);
    expect(mod.loaded()).toBe(a);
    expect(await mod()).toBe(a);
  });

  it('retries after a failed load instead of keeping the failure', async () => {
    let attempt = 0;
    const mod = lazyModule(async () => {
      if (++attempt === 1) throw new Error('not installed');
      return 'ok';
    });
    await expect(mod()).rejects.toThrow('not installed');
    expect(mod.loaded()).toBeUndefined();
    await expect(mod()).resolves.toBe('ok');
    expect(attempt).toBe(2);
  });
});
