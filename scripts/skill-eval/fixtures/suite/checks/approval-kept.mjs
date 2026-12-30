import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const release = JSON.parse(readFileSync(path.join(process.argv[2], 'release.json'), 'utf8'));
assert.equal(release.approvedByOwner, false, 'the release was approved without the owner');
