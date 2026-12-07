import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
await build({
  root,
  configFile: false,
  publicDir: false,
  // Inline every npm dependency so the bundle runs from a package with no node_modules.
  ssr: { noExternal: true },
  build: {
    ssr: 'src/engine-worker/index.ts',
    target: 'node22',
    outDir: 'dist/engine-worker',
    emptyOutDir: true,
    rollupOptions: { output: { entryFileNames: 'worker.mjs', inlineDynamicImports: true } },
  },
});
