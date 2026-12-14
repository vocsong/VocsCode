/**
 * Build the self-contained Node worker bundle for the Vocs Engine:
 * node scripts/build-engine-worker.mjs   (writes dist/engine-worker/worker.mjs)
 * Every npm dependency is inlined and the only imports left are Node built-ins; the build fails if
 * anything else stays external. The worker serves Pi and Claude chat, not Cursor. The Cursor SDK
 * that desktop modules load lazily is replaced by a stub that throws.
 */
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));
const allowedExternal = (id) => builtins.has(id) || id.startsWith('node:');

/** True when the node awaits outside every function. */
function awaitsAtTopLevel(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some(awaitsAtTopLevel);
  if (typeof node.type !== 'string') return false;
  if (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await)) return true;
  if (node.type === 'VariableDeclaration' && node.kind === 'await using') return true;
  if (node.type.includes('Function')) return false;
  return Object.values(node).some(awaitsAtTopLevel);
}

/** Build the worker bundle as `<outDir>/worker.mjs`. `entry` is for tests of the build's own checks. */
export async function buildEngineWorker(outDir = path.join(root, 'dist', 'engine-worker'), { logLevel, entry = 'src/engine-worker/index.ts' } = {}) {
  await build({
    root,
    configFile: false,
    publicDir: false,
    logLevel,
    resolve: { alias: { '@cursor/sdk': path.join(root, 'src', 'engine-worker', 'cursor-sdk-unavailable.ts') } },
    // Inline every npm dependency so the bundle runs from a package with no node_modules.
    ssr: { noExternal: true },
    build: {
      ssr: entry,
      target: 'node22',
      outDir,
      emptyOutDir: true,
      rollupOptions: {
        output: { entryFileNames: 'worker.mjs', inlineDynamicImports: true },
        plugins: [{
          name: 'engine-worker-externals',
          // The bundle is one module and lazily imported modules are inlined after the entry body,
          // so a top-level await would run code before those modules are initialized.
          moduleParsed(info) {
            if (!info.ast) this.error(`engine worker build cannot check ${info.id} for top-level await`);
            if (awaitsAtTopLevel(info.ast)) this.error(`engine worker bundle must not use top-level await (${info.id})`);
          },
          generateBundle(_options, bundle) {
            const left = Object.values(bundle)
              .flatMap((chunk) => (chunk.type === 'chunk' ? [...chunk.imports, ...chunk.dynamicImports] : []))
              .filter((id) => !allowedExternal(id));
            if (left.length) this.error(`engine worker bundle must not import ${[...new Set(left)].join(', ')}`);
            // The Cursor SDK loads unshipped chunks at run time, which the import check cannot see.
            const cursor = Object.values(bundle)
              .flatMap((chunk) => (chunk.type === 'chunk' ? chunk.moduleIds : []))
              .filter((id) => /node_modules[\\/]@cursor[\\/]/.test(id));
            if (cursor.length) this.error(`engine worker bundle must not inline the Cursor SDK (${cursor[0]})`);
          },
        }],
      },
    },
  });
  return path.join(outDir, 'worker.mjs');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildEngineWorker();
}
