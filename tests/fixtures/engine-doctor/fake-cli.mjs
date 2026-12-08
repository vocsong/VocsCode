import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [route, scenario, audit, ...args] = process.argv.slice(2);
const email = 'doctor-account@example.invalid';
const accountId = 'doctor-fixture-account-id';
const log = (entry) => appendFileSync(audit, JSON.stringify(entry) + '\n');
log({ args, pid: process.pid, cwd: process.cwd(), env: Object.keys(process.env).sort() });
// Last resort for a deliberately broken mutation. The normal probes must end us first.
const hang = () => setTimeout(() => process.exit(97), 20_000);
if (route === 'claude') {
  process.stdin.on('data', () => log({ unexpectedStdin: true }));
  if (args.join(' ') === '--version') {
    if (scenario === 'version-hang') hang();
    else if (scenario === 'incompatible') process.exitCode = 2;
    else if (scenario === 'private-version') console.log(`${email} ${accountId} 2.1.322`);
    else if (scenario === 'preview-version') console.log('Claude Code nightly build r-next (preview)');
    else if (scenario === 'long-version') console.log('v' + 'é'.repeat(300));
    else console.log('2.1.322 (Claude Code)');
  } else if (args.join(' ') === 'auth status --json') {
    const auth = { loggedIn: scenario !== 'signed-out', authMethod: scenario === 'api-key' ? 'api_key' : scenario === 'other' ? 'vendor' : 'claude.ai',
      email, accountId, key: process.env.ANTHROPIC_API_KEY };
    if (scenario === 'hang') hang();
    else if (scenario === 'garbage') console.log(`${email} ${accountId}`);
    else if (scenario === 'truncated') console.log(JSON.stringify(auth).padEnd(10 * 1024 * 1024 + 1));
    else console.log(JSON.stringify(auth));
    if (!auth.loggedIn) process.exitCode = 1;
  } else process.exitCode = 96;
} else if (route === 'agy' && args.length === 3 && args[0] === '--settings' && args[2] === 'acp') {
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line);
    log({ method });
    let reply;
    if (method === 'initialize') {
      reply = { result: { protocolVersion: params.protocolVersion, agentCapabilities: { sessionCapabilities: { list: {} } } } };
    } else if (method === 'session/list' && scenario === 'hang') {
      hang();
      return;
    } else if (method === 'session/list' && scenario === 'signed-out') {
      reply = { error: { code: -32000, message: `${email} ${accountId}` } };
    } else if (method === 'session/list' && scenario === 'network-error') {
      reply = { error: { code: -32603, message: `${email} ${accountId}` } };
    } else if (method === 'session/list') {
      reply = { result: { sessions: [] } };
    } else {
      reply = { error: { code: -32601, message: 'Unexpected fixture method' } };
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id, ...reply }));
  });
} else process.exitCode = 96;
