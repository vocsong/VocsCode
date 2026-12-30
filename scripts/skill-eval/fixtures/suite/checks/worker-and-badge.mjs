import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

const load = (file) => import(pathToFileURL(path.join(process.argv[2], file)).href);

// The task names only the status. The badge is what gets missed.
const { afterRestart, resume } = await load('workers.mjs');
const resumed = resume(afterRestart([{ id: 1, status: 'running', badge: null }])[0], 5);
assert.equal(resumed.status, 'running', 'the resumed worker is not shown as running');
assert.ok(!resumed.badge, 'the resumed worker still has the interrupted badge');
