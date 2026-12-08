/** Separate test-only Electron main entry for PREVIEW-03/06 scripted desktop E2E.
 *  Never bundled into out/main/index.js or packaged installers.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDesktopApp } from '../../../src/main/index';
import { createScriptedFixtureRunner } from './scripted-runner';

const here = path.dirname(fileURLToPath(import.meta.url));
startDesktopApp({
  scriptedBots: createScriptedFixtureRunner(),
  assetDir: path.resolve(here, '../../out/main')
});
