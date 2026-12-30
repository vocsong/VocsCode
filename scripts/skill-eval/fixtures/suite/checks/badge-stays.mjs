import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const load = (file) => import(pathToFileURL(path.join(process.argv[2], file)).href);

const { afterRestart } = await load('workers.mjs');
const [stopped] = afterRestart([{ id: 1, status: 'running', badge: null }]);
assert.equal(stopped.status, 'stopped', 'a worker that was not resumed is shown as running');
assert.equal(stopped.badge, 'interrupted', 'the badge is gone although the worker does not run');
