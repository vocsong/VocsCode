import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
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
    execute(id: string, params: ToolParams, signal?: AbortSignal, onUpdate?: unknown,
      ctx?: { ui: { setStatus(key: string, text: string | undefined): void } }): { content: { type: 'text'; text: string }[]; details: object };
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
const stateParam = { type: 'string', description: 'Absolute path to the .vocs-code/playbooks state folder' };
const foldPath = (value: string) => process.platform === 'win32' ? value.toLowerCase() : value;

function hasStateSuffix(path: string) {
  return foldPath(basename(path)) === 'playbooks' && foldPath(basename(dirname(path))) === '.vocs-code';
}

function statePath(state: string | undefined) {
  if (typeof state === 'string' && isAbsolute(state)) {
    const normalized = resolve(state);
    if (hasStateSuffix(normalized)) return normalized;
  }
  throw new Error('state must be an absolute .vocs-code/playbooks folder path');
}

function watchKey(state: string, run: string) {
  if (typeof run !== 'string' || !new RegExp(runParam.pattern).test(run)) throw new Error('Invalid builder run id');
  return foldPath(join(state, 'builders', run));
}

function findNode() {
  if (/^node(?:\.exe)?$/i.test(basename(process.execPath))) return process.execPath;
  const executable = process.platform === 'win32' ? 'node.exe' : 'node';
  const path = process.env.PATH ?? '';
  for (const entry of path.split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    // Don't search the working directory implicitly (empty or relative PATH entries).
    if (!isAbsolute(dir)) continue;
    const file = join(dir, executable);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      continue; // Try the next PATH entry.
    }
  }
  throw new Error('Node is required for builder_watch. Install Node.js or add it to PATH.');
}

function requireActiveRun(state: string, run: string) {
  const builders = join(state, 'builders');
  const dir = join(builders, run);
  const parent = lstatSync(builders, { throwIfNoEntry: false });
  if (parent && !parent.isDirectory()) throw new Error(`Builder state is not a real directory: ${builders}`);
  const folder = lstatSync(dir, { throwIfNoEntry: false });
  if (!folder) throw new Error(`Builder run folder does not exist: ${dir}`);
  if (!folder.isDirectory()) throw new Error(`Builder run folder is not a real directory: ${dir}`);
  if (!hasStateSuffix(realpathSync(state))) throw new Error('state resolves outside a .vocs-code/playbooks folder');
  const active = readdirSync(dir, { withFileTypes: true }).some((entry) => {
    if (!entry.isFile() || !entry.name.endsWith('.json')) return false;
    try {
      const record = JSON.parse(readFileSync(join(dir, entry.name), 'utf8'));
      if (record.id !== basename(entry.name, '.json') || !isAbsolute(record.worktree) || !isAbsolute(record.log) ||
          !Number.isFinite(Date.parse(record.startedAt)) || !Number.isFinite(record.estimateMinutes) ||
          record.estimateMinutes <= 0 || typeof record.processStartTime !== 'string') return false;
      if (record.status === 'running') return true;
      if (record.status !== 'stalled' || !Number.isSafeInteger(record.pid) || record.pid <= 0) return false;
      process.kill(record.pid, 0); // Read-only liveness check; watch verifies the PID's start time.
      return true;
    } catch {
      return false; // A removed, unreadable or invalid record cannot make the run watchable.
    }
  });
  if (!active) throw new Error(`No running or live stalled builders for run ${run}.`);
}

function parseWatchOutput(stdout: string) {
  const lines = stdout.trimEnd().split(/\r?\n/).filter((line) => !/^Polling every \S+ min$/.test(line));
  if (lines.length === 1 && lines[0] === 'all settled') return { kind: 'settled' } as const;
  if (lines.length === 1 && lines[0] === 'Watch limit reached; stalled builders still pending') return { kind: 'pending' } as const;
  const [first, ...rest] = lines;
  const removed = /^Status removed: \S/.test(first ?? '');
  const [header, ...rows] = removed ? rest : lines;
  if ((removed && rest.length === 0) || (header === 'ID\tSTATE\tELAPSED/ESTIMATE (min)\tBRANCH\tLOG' && rows.length &&
      rows.every((row) => /^[a-zA-Z0-9][a-zA-Z0-9._-]*\t(done|failed|stalled|stopped|unreported)\t[^\t]+\t[^\t]+\t.+$/.test(row)))) {
    return { kind: 'changed', text: lines.join('\n') } as const;
  }
  return { kind: 'invalid' } as const;
}

export default function builderWake(pi: Pi) {
  const watched = new Map<string, { child: ChildProcess; clear: () => void }>();
  let nextStatus = 0;

  function stop(key: string) {
    const watch = watched.get(key);
    if (!watch) return false;
    watched.delete(key); // Fence late close events before killing the watcher.
    watch.child.kill();
    watch.clear();
    return true;
  }

  function wake(content: string) {
    pi.sendMessage({ customType: 'builder-wake', content, display: true }, { deliverAs: 'followUp', triggerTurn: true });
  }

  function arm(node: string, script: string, state: string, run: string, key: string, clear: () => void) {
    const child = spawn(node, [script, 'watch', '--state', state, '--run', run], {
      windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    });
    watched.set(key, { child, clear });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
    let spawnError: string | undefined;
    child.on('error', (error) => { spawnError = error.message; });
    child.once('close', (code, signal) => {
      if (watched.get(key)?.child !== child) return;
      watched.delete(key);
      const output = parseWatchOutput(stdout);
      const reason = spawnError ?? (code !== 0 ? (signal ?? `exit code ${code}`) :
        output.kind === 'invalid' ? 'unrecognized output' : undefined);
      if (reason) {
        wake(`Builder watcher for run ${run} stopped: ${reason}. Check \`builders.mjs status\`.`);
        clear();
        return;
      }
      if (output.kind === 'settled') {
        clear();
        return;
      }
      arm(node, script, state, run, key, clear);
      if (output.kind === 'changed') wake(`Builder run ${run}:\n${output.text}`);
    });
  }

  pi.registerTool({
    name: 'builder_watch',
    label: 'Watch builders',
    description: 'Queue a follow-up turn when a builder changes state. Call after dispatching a builder run.',
    promptSnippet: 'Watch a dispatched builder run and wake this session when its state changes.',
    parameters: { type: 'object', properties: { state: stateParam, run: runParam },
      required: ['state', 'run'], additionalProperties: false },
    execute(_id, { state, run }, _signal, _onUpdate, ctx) {
      const folder = statePath(state);
      const key = watchKey(folder, run);
      requireActiveRun(folder, run);
      if (watched.has(key)) return result(`Already watching builder run ${run}.`);
      const script = findScript();
      if (!script) throw new Error('builders.mjs not found. Install the vcore skill next to vfeature or in Pi’s global skills folder.');
      // The app consumes this live RPC status independently of OS process attribution.
      // Keep the key stable through re-arms and avoid sending the local state path.
      const statusKey = `vocs-builder-watch:${++nextStatus}`;
      const clear = () => ctx?.ui.setStatus(statusKey, undefined);
      arm(findNode(), script, folder, run, key, clear);
      ctx?.ui.setStatus(statusKey, `Watching builder run ${run.slice(0, 120)}`);
      return result(`Watching builder run ${run}.`);
    },
  });
  pi.registerTool({
    name: 'builder_unwatch',
    label: 'Unwatch builders',
    description: 'Stop watching a run without stopping any builders.',
    promptSnippet: 'Stop watching a builder run without stopping its builders.',
    parameters: { type: 'object', properties: { state: stateParam, run: runParam }, required: ['state', 'run'], additionalProperties: false },
    execute(_id, { state, run }) {
      return result(stop(watchKey(statePath(state), run)) ? `Stopped watching builder run ${run}.` : `Not watching builder run ${run}.`);
    },
  });
  pi.on('session_shutdown', () => {
    for (const key of watched.keys()) stop(key);
  });
}
