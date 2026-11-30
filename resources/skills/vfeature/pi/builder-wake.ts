import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Only the Pi API surface used here; no Pi SDK or schema package is needed at runtime.
type ToolParams = { run: string; state?: string };
interface Pi {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet: string;
    parameters: object;
    execute(id: string, params: ToolParams): { content: { type: 'text'; text: string }[]; details: object };
  }): void;
  sendMessage(message: { customType: string; content: string; display: boolean }, options: {
    deliverAs: 'followUp'; triggerTurn: true;
  }): void;
  on(event: 'session_shutdown', handler: () => void): void;
}

const bundledScript = fileURLToPath(new URL('../../vcore/scripts/builders.mjs', import.meta.url));
const scriptRel = ['vcore', 'scripts', 'builders.mjs'];
function findScript() {
  // A copy in ~/.pi/agent/extensions cannot use the bundle's relative path.
  return [bundledScript, fileURLToPath(new URL('../skills/vcore/scripts/builders.mjs', import.meta.url)),
    join(homedir(), '.agents', 'skills', ...scriptRel)].find((file) => existsSync(file));
}

const runParam = { type: 'string', description: 'Builder run id', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]*$' };
const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });

export default function builderWake(pi: Pi) {
  const watched = new Map<string, ChildProcess>();

  function stop(run: string) {
    const child = watched.get(run);
    watched.delete(run); // Fence late close events before killing the watcher.
    child?.kill();
    return Boolean(child);
  }

  function arm(script: string, state: string, run: string) {
    // Pi is running under Node. Use that executable rather than resolving node from the project cwd.
    const child = spawn(process.execPath, [script, 'watch', '--state', state, '--run', run], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    });
    watched.set(run, child);
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    child.on('error', (error) => {
      if (watched.get(run) === child) console.error(`builder_watch (${run}): ${error.message}`);
    });
    child.once('close', (code) => {
      if (watched.get(run) !== child) return;
      watched.delete(run);
      if (code !== 0) return;
      const text = stdout.trim();
      // Poll/limit diagnostics aren't transitions. A capped watch with stalled builders is still pending.
      const lines = text.split(/\r?\n/);
      if (lines.includes('all settled')) return;
      const changed = lines.some((line) => line.startsWith('ID\tSTATE\t') || line.startsWith('Status removed: '));
      if (!changed && !lines.includes('Watch limit reached; stalled builders still pending')) return;
      arm(script, state, run);
      if (changed) pi.sendMessage({ customType: 'builder-wake', content: `Builder run ${run}:\n${text}`, display: true },
        { deliverAs: 'followUp', triggerTurn: true });
    });
  }

  pi.registerTool({
    name: 'builder_watch',
    label: 'Watch builders',
    description: 'Queue a follow-up turn when a builder changes state. Call after dispatching a builder run.',
    promptSnippet: 'Watch a dispatched builder run and wake this session when its state changes.',
    parameters: { type: 'object', properties: { state: { type: 'string', description: 'Absolute state folder path' }, run: runParam },
      required: ['state', 'run'], additionalProperties: false },
    execute(_id, { state, run }) {
      if (typeof state !== 'string' || !isAbsolute(state)) throw new Error('state must be an absolute folder path');
      if (typeof run !== 'string' || !new RegExp(runParam.pattern).test(run)) throw new Error('Invalid builder run id');
      if (watched.has(run)) return result(`Already watching builder run ${run}.`);
      const script = findScript();
      if (!script) throw new Error('builders.mjs not found. Install the vcore skill next to vfeature or in Pi’s global skills folder.');
      arm(script, state, run);
      return result(`Watching builder run ${run}.`);
    },
  });
  pi.registerTool({
    name: 'builder_unwatch',
    label: 'Unwatch builders',
    description: 'Stop watching a run without stopping any builders.',
    promptSnippet: 'Stop watching a builder run without stopping its builders.',
    parameters: { type: 'object', properties: { run: runParam }, required: ['run'], additionalProperties: false },
    execute(_id, { run }) {
      return result(stop(run) ? `Stopped watching builder run ${run}.` : `Not watching builder run ${run}.`);
    },
  });
  pi.on('session_shutdown', () => {
    for (const run of watched.keys()) stop(run);
  });
}
