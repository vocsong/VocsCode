/** Build the separate test-only scripted Electron main entry into out-bots-test/main/index.js.
 *  Production out/main/index.js is untouched and excludes all test runners.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { externalizeDepsPlugin } from 'electron-vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export async function buildScriptedBotsMain(): Promise<string> {
  const outDir = path.join(root, 'out-bots-test', 'main');
  await build({
    root,
    configFile: false,
    logLevel: 'warn',
    define: { __VOCS_BOTS_TEST_ENTRY__: 'true' },
    plugins: [externalizeDepsPlugin()],
    resolve: { alias: { '@shared': path.join(root, 'src', 'shared') } },
    build: {
      ssr: path.join(root, 'tests', 'support', 'bots', 'scripted-main.ts'),
      outDir,
      emptyOutDir: true,
      target: 'node22',
      rollupOptions: {
        output: { format: 'es', entryFileNames: 'index.js' }
      }
    }
  });
  return path.join(outDir, 'index.js');
}
