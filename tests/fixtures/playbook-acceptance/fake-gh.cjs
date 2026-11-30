// Shared strict reply queue for the readiness and acceptance tests. Log every call, including mismatches.
const fs = require('node:fs');
const args = process.argv.slice(2);
const { TEST_GH_CALLS: calls, TEST_GH_REPLIES: replies, TEST_GH_HANDLER: handler } = process.env;
const index = fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean).length;
fs.appendFileSync(calls, JSON.stringify(args) + '\n');
const reply = JSON.parse(fs.readFileSync(replies, 'utf8'))[index];
if (!reply || JSON.stringify(reply[0]) !== JSON.stringify(args)) {
  console.error(`Unexpected gh command: ${JSON.stringify(args)}; expected ${JSON.stringify(reply?.[0])}`);
  process.exit(90);
}
const body = handler ? require(handler)(args, reply[1]) : reply[1];
if (body !== null) console.log(JSON.stringify(body));
process.exitCode = reply[2] ?? 0;
