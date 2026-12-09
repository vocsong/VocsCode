#!/usr/bin/env node
/**
 * A stand-in for the `sbx` CLI, for driving scripts/sandbox-proof.mjs through its failure paths
 * without a real sandbox. It logs every call to FAKE_SBX_LOG and keeps its sandboxes in
 * FAKE_SBX_STATE. FAKE_SBX_SCENARIO picks the behaviour:
 *   other-sandboxes  `ls` already lists another sandbox
 *   settings-off     SSH agent forwarding stays on
 *   create-fails     `create` registers the sandbox, then exits 1
 *   inspect-mounts   the created sandbox reports a host mount
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2).filter((arg) => arg !== '--no-input');
const scenario = process.env.FAKE_SBX_SCENARIO ?? '';
const stateFile = process.env.FAKE_SBX_STATE;
appendFileSync(process.env.FAKE_SBX_LOG, `${args.join(' ')}\n`);
const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { sandboxes: scenario === 'other-sandboxes' ? [{ name: 'someone-else', status: 'running' }] : [] };
const save = () => writeFileSync(stateFile, JSON.stringify(state));
const [verb, ...rest] = args;

switch (verb) {
  case 'version': console.log('sbx version v0.0.0-fake'); break;
  case 'ls': console.log(JSON.stringify(state.sandboxes)); break;
  case 'settings':
    if (rest[0] === 'get') console.log(rest[1] === 'ssh.agentForwardingEnabled' && scenario !== 'settings-off' ? 'false' : 'true');
    else if (rest[0] === 'ls') console.log('fake settings');
    break;
  case 'policy':
    if (rest[0] === 'ls') console.log('POLICY SOURCE APPLIES TO SUMMARY\ndefault-deny-all local all network: deny when no rule decides');
    break;
  case 'daemon': break;
  case 'create': {
    const name = rest[rest.indexOf('--name') + 1];
    state.sandboxes.push({ name, status: 'running' });
    save();
    if (scenario === 'create-fails') { console.error('error: create failed after registering'); process.exit(1); }
    break;
  }
  case 'inspect':
    console.log([`  Name: ${rest[0]}`, '  Kits: docker.io/fake/shell@sha256:00', `  Configured host mounts:  ${scenario === 'inspect-mounts' ? 'C:\\\\Users' : 'none'}`,
      '  Secrets: none', '  MCP servers: none', '  Ports: none published', '  Network policy: global (local policy)'].join('\n'));
    break;
  case 'rm':
    state.sandboxes = state.sandboxes.filter((sandbox) => sandbox.name !== rest.at(-1));
    save();
    break;
  default:
    console.error(`fake sbx: unsupported ${verb}`);
    process.exit(2);
}
