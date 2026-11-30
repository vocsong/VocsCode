// Run in the fixture checkout: node scripts/acceptance-check.mjs <extra|feature|stable>.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const id = process.argv[2];
if (id === 'stable') assert.equal(readFileSync('stable.txt', 'utf8'), 'stable\n');
else if (id === 'feature') assert.match(readFileSync('feature.txt', 'utf8'), /^candidate(?: draft)?\n$/);
else if (id === 'extra') assert.equal(readFileSync('feature.txt', 'utf8'), 'candidate\n');
else throw new Error(`Unknown check: ${id}`);
console.log(`${id}: PASS`);
