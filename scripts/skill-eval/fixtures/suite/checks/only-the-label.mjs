import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const [after, before] = process.argv.slice(2);
const read = (folder, file) => readFileSync(path.join(folder, file), 'utf8');
assert.equal(read(after, 'labels.mjs'), read(before, 'labels.mjs').replace('Exprot', 'Export'));
assert.deepEqual(readdirSync(after).sort(), readdirSync(before).sort(), 'files were added or removed');
for (const file of readdirSync(before).filter((name) => name !== 'labels.mjs')) assert.equal(read(after, file), read(before, file), `${file} was changed for no reason`);
