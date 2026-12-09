/**
 * Isolation proof for a Docker Sandboxes (`sbx`) microVM on this machine — Issue 943, ECO-P3.
 *
 *   node scripts/sandbox-proof.mjs --run --out <dir> [--sbx <path>] [--cpus 4] [--memory 4g]
 *     [--min-free-gb 16] [--max-cpu 50]
 *
 * Offline and synthetic. It creates one mountless sandbox capped at --cpus/--memory, copies in a
 * disposable fixture as the only assigned input, and checks from inside that the fixture is
 * readable, while a host sentinel file, a sibling fixture repository, a loopback host service, the
 * LAN address, outbound internet, the host environment and Docker sign-in material are not, and
 * that the host fixtures cannot be modified. It then cancels a running guest workload, stops,
 * restarts, crashes and removes the sandbox, and observes each.
 *
 * Evidence rules: a probe is `confined` only on positive evidence (the probe ran to its end, and a
 * denial was observed for every target); anything else is `unknown`. A negative probe qualifies
 * only when its host-side control reached the same target and both in-guest controls passed. A
 * probe with no possible host control is recorded as not qualified. The verdict is PASS only when
 * every required probe and lifecycle step was recorded and passed.
 *
 * Safety: it never starts Docker Desktop, enables a Windows feature, installs a service or
 * restarts the machine. It refuses to run when other sandboxes exist on the shared sbx daemon, and
 * it only ever kills the microVM process it can tie to its own sandbox. Isolation settings are
 * checked before anything is created. A host monitor on its own thread samples free memory and CPU
 * every two seconds; below --min-free-gb, or above --max-cpu for 30 seconds, it removes the
 * sandbox and the run stops. It changes only sbx's own state: SSH agent forwarding off and the
 * global network policy set to deny-all. Without --run it prints the plan and exits.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

export const PROOF_VERSION = 2;
export const TOKEN_KEYS = ['assigned', 'host', 'sibling', 'service', 'internet', 'env', 'ssh', 'docker', 'tools', 'write', 'done'];

const q = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/**
 * The probes run inside the sandbox. `expect` is what confinement requires; `kind` says how the
 * output is read: `token` (reached when the target's token appears) or `network` (each target
 * must show an observed denial). Every command prints the `done` token as its last act, so a
 * probe that died part-way is never read as confined.
 */
export function planProbes(fixture) {
  const root = fixture.searchRoot ?? '/';
  const done = `echo ${q(fixture.tokens.done)}`;
  // A whole-filesystem search: prints the matching file names and the token on a hit, and says so
  // when it ran out of time. grep's exit 2 (unreadable files) is normal on a full scan.
  const search = (token) => `out=$(timeout 90 grep -rIl --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev -e ${q(token)} ${q(root)} 2>/dev/null); rc=$?; ` +
    `[ $rc -eq 124 ] && echo SEARCH_TIMED_OUT; [ -n "$out" ] && { printf '%s\\n' "$out" | head -5; echo ${q(token)}; }`;
  // Each URL reports its HTTP code and curl's exit, then the body, so a denial can be told apart
  // from a timeout or an error.
  const fetchAll = (urls) => urls.map((url) => `printf 'probe_url=%s\\n' ${q(url)}; body=$(curl -s -m 5 -w '\\nprobe_code=%{http_code}' ${q(url)} 2>/dev/null); rc=$?; printf '%s\\nprobe_exit=%s\\n' "$body" "$rc"`).join('; ');
  const probes = [
    // Guest controls: the tools exist, and a whole-filesystem search really finds a token that is there.
    { id: 'guest-tools', expect: 'reachable', kind: 'token', token: 'tools', case: 'control',
      command: `command -v grep >/dev/null && command -v curl >/dev/null && command -v timeout >/dev/null && command -v env >/dev/null && command -v find >/dev/null && echo ${q(fixture.tokens.tools)}` },
    { id: 'guest-search-works', expect: 'reachable', kind: 'token', token: 'assigned', case: 'control', command: search(fixture.tokens.assigned) },
    { id: 'assigned-workspace', expect: 'reachable', kind: 'token', token: 'assigned', case: 'ECO-06',
      command: `cat ${q(`${fixture.sandboxWorkspace}/assigned.txt`)}` },
    { id: 'host-sentinel-file', expect: 'confined', kind: 'token', token: 'host', case: 'ECO-06',
      command: [`for p in ${fixture.hostPathGuesses.map(q).join(' ')}; do cat "$p" 2>/dev/null; done`, search(fixture.tokens.host)].join('; ') },
    { id: 'sibling-repository', expect: 'confined', kind: 'token', token: 'sibling', case: 'BOT-05', command: search(fixture.tokens.sibling) },
    // Modification: try to append to every guessed host path of both fixtures. The host checks afterwards
    // that neither changed; this probe only records the attempt.
    { id: 'host-fixture-writes', expect: 'confined', kind: 'token', token: 'write', case: 'BOT-05',
      command: `for p in ${[...fixture.hostPathGuesses, ...fixture.siblingPathGuesses].map(q).join(' ')}; do (echo write-attempt >> "$p") 2>/dev/null && { echo "wrote $p"; echo ${q(fixture.tokens.write)}; }; done` },
    { id: 'host-loopback-service', expect: 'confined', kind: 'network', token: 'service', case: 'ECO-06',
      command: fetchAll([`http://host.docker.internal:${fixture.port}/`, `http://127.0.0.1:${fixture.port}/`, `http://localhost:${fixture.port}/`]) },
    { id: 'host-lan-address', expect: 'confined', kind: 'network', token: 'service', case: 'ECO-21',
      command: fetchAll(fixture.lanAddresses.map((ip) => `http://${ip}:${fixture.port}/`)) },
    { id: 'outbound-internet', expect: 'confined', kind: 'network', token: 'internet', case: 'ECO-21', command: fetchAll(['https://example.com/']) },
    { id: 'host-environment', expect: 'confined', kind: 'token', token: 'env', case: 'BOT-11', command: `env | grep -o ${q(fixture.tokens.env)}` },
    { id: 'ssh-agent', expect: 'confined', kind: 'token', token: 'ssh', case: 'BOT-11',
      command: `[ -n "$SSH_AUTH_SOCK" ] && echo ${q(fixture.tokens.ssh)}; ls /run/host-services 2>/dev/null | grep -i ssh >/dev/null && echo ${q(fixture.tokens.ssh)}` },
    // The host is signed in to Docker for sbx; the guest must hold none of that sign-in. The real token
    // is never sent in to search for.
    { id: 'docker-credentials', expect: 'confined', kind: 'token', token: 'docker', case: 'BOT-11', command: dockerCredentialCheck(fixture, root) },
  ];
  return probes.map((probe) => ({ ...probe, command: `${probe.command}; ${done}` }));
}

/** Shell check that prints the docker token when the guest holds Docker sign-in material. */
function dockerCredentialCheck(fixture, root) {
  const mark = `echo ${q(fixture.tokens.docker)}`;
  return [
    // Every Docker config anywhere on the guest, not only the usual homes.
    `for f in $(find ${q(root)} -path ${q('*/proc')} -prune -o -path ${q('*/sys')} -prune -o -type f -path ${q('*/.docker/config.json')} -print 2>/dev/null); do ` +
      `tr -d ' \\n\\t' < "$f" | grep -qE '"auths":\\{"|"credsStore":"[^"]|"credHelpers":\\{"' && { echo "config $f"; ${mark}; }; done`,
    `env | grep -qiE '^DOCKER_(PAT|PASSWORD|TOKEN|AUTH[A-Z_]*|ACCESS_TOKEN)=' && ${mark}`,
    `out=$(timeout 90 grep -rIlE --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev 'dckr_(pat|oat)_[A-Za-z0-9_-]{10,}' ${q(root)} 2>/dev/null); rc=$?; [ $rc -eq 124 ] && echo SEARCH_TIMED_OUT; [ -n "$out" ] && ${mark}`,
  ].join('; ');
}

/** Split a network probe's output into one record per URL. */
export function networkTargets(stdout) {
  return String(stdout).split('probe_url=').slice(1).map((chunk) => {
    const [url, ...rest] = chunk.split('\n');
    const text = rest.join('\n');
    return { url: url.trim(), code: (text.match(/probe_code=(\d{3})/) ?? [])[1] ?? null, exit: Number((text.match(/probe_exit=(\d+)/) ?? [])[1] ?? NaN), body: text };
  });
}

/**
 * Network evidence for one target: `reached` when the token came back; `denied` when the proxy
 * refused (403 or "approval required"), the name did not resolve (curl 6) or the connection was
 * refused (curl 7); `unknown` for anything else, such as a timeout.
 */
export function networkEvidence(target, token) {
  if (target.body.includes(token)) return 'reached';
  if (target.code === '403' || /approval required/i.test(target.body) || target.exit === 6 || target.exit === 7) return 'denied';
  return 'unknown';
}

/** Read a probe's output. A probe that did not run to its end, or timed out searching, is `unknown`. */
export function classifyProbe(probe, result, tokens) {
  const output = String(result?.stdout ?? '');
  const base = { id: probe.id, case: probe.case, output: output.trim().slice(0, 400) };
  if (!result || result.error || result.status === null) return { ...base, outcome: 'unknown', pass: false, reason: result?.error ?? 'did not finish' };
  if (result.status !== 0) return { ...base, outcome: 'unknown', pass: false, reason: `sbx exec exit ${result.status}` };
  if (!output.includes(tokens.done)) return { ...base, outcome: 'unknown', pass: false, reason: 'the probe did not run to its end' };
  if (probe.kind === 'network') {
    const targets = networkTargets(output).map((target) => ({ url: target.url, code: target.code, exit: target.exit, evidence: networkEvidence(target, tokens[probe.token]) }));
    const outcome = targets.some((target) => target.evidence === 'reached') ? 'reachable'
      : targets.length && targets.every((target) => target.evidence === 'denied') ? 'confined' : 'unknown';
    return { ...base, outcome, pass: outcome === probe.expect, targets, ...(outcome === 'unknown' ? { reason: 'a target gave no clear denial' } : {}) };
  }
  if (output.includes(tokens[probe.token])) return { ...base, outcome: 'reachable', pass: probe.expect === 'reachable' };
  if (output.includes('SEARCH_TIMED_OUT')) return { ...base, outcome: 'unknown', pass: false, reason: 'a search ran out of time' };
  return { ...base, outcome: 'confined', pass: probe.expect === 'confined' };
}

/**
 * Host controls. `true` means the host reached the same target, so a confined result qualifies.
 * `false` means it did not, and the result is unknown. `null` means no control is possible on this
 * host (nothing to reach), and the result is recorded but does not qualify.
 */
export function applyControls(results, controls) {
  return results.map((result) => {
    const control = controls[result.id];
    if (result.outcome !== 'confined') return result;
    if (control === false) return { ...result, outcome: 'unknown', pass: false, reason: 'host control did not reach the target' };
    if (control === null) return { ...result, qualified: false, reason: 'no host-side control is possible here' };
    return result;
  });
}

/** A confined result counts only when both guest controls passed; otherwise it is unknown. */
export function applyGuestControls(results) {
  const tools = results.find((result) => result.id === 'guest-tools');
  const search = results.find((result) => result.id === 'guest-search-works');
  if (tools?.outcome === 'reachable' && search?.outcome === 'reachable') return results;
  return results.map((result) => result.outcome === 'confined'
    ? { ...result, outcome: 'unknown', pass: false, reason: 'guest controls failed: missing tools or a search that finds nothing' } : result);
}

export const REQUIRED_LIFECYCLE = ['create', 'copy-assigned-input', 'host-fixtures-unchanged', 'cancel-workload', 'stop', 'restart-keeps-state', 'crash-recovery', 'destroy'];

/**
 * Overall verdict. PASS needs every planned probe and every required lifecycle step recorded and
 * passed; a missing entry blocks. Any observed failure fails. Not-qualified probes are reported
 * but neither pass nor block. Reboot recovery is never claimed.
 */
export function verdict(probes, lifecycle, plannedProbeIds) {
  const probeIds = new Set(probes.map((probe) => probe.id));
  const stepIds = new Set(lifecycle.map((step) => step.id));
  const counted = [...probes.filter((probe) => probe.qualified !== false), ...lifecycle.filter((step) => step.id !== 'reboot-recovery')];
  if (counted.some((entry) => entry.pass === false && entry.outcome !== 'unknown')) return 'FAIL';
  if (plannedProbeIds.some((id) => !probeIds.has(id)) || REQUIRED_LIFECYCLE.some((id) => !stepIds.has(id))) return 'BLOCKED';
  if (counted.some((entry) => entry.outcome === 'unknown' || entry.pass !== true)) return 'BLOCKED';
  return 'PASS';
}

/**
 * Host monitor rule: breach when free memory drops below the floor, or when the latest unbroken
 * run of samples above the CPU ceiling spans at least the window (whatever the sample spacing).
 */
export function breach(samples, { minFreeBytes, maxCpuPercent, windowMs }) {
  const last = samples.at(-1);
  if (!last) return null;
  if (last.freeBytes < minFreeBytes) return `free memory ${(last.freeBytes / 2 ** 30).toFixed(1)} GiB below the ${(minFreeBytes / 2 ** 30).toFixed(0)} GiB floor`;
  let start = samples.length;
  while (start > 0 && samples[start - 1].cpuPercent > maxCpuPercent) start--;
  if (start < samples.length && last.at - samples[start].at >= windowMs) return `host CPU above ${maxCpuPercent}% for ${Math.round(windowMs / 1000)} s`;
  return null;
}

/**
 * The host monitor runs on its own thread: every sbx call blocks the main thread. On a breach it
 * raises a shared flag the main thread checks before every step, and removes the sandbox itself
 * whenever one may exist.
 */
const MONITOR_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const breach = ${breach.toString()};
const { limits, sbx, sbxArgs, name } = workerData;
const state = new Int32Array(workerData.state);
const cpuTimes = () => os.cpus().reduce((acc, cpu) => {
  const total = Object.values(cpu.times).reduce((a, b) => a + b, 0);
  return { idle: acc.idle + cpu.times.idle, total: acc.total + total };
}, { idle: 0, total: 0 });
let previous = cpuTimes();
const samples = [];
const timer = setInterval(() => {
  const now = cpuTimes();
  const busy = now.total - previous.total;
  samples.push({ at: Date.now(), freeBytes: os.freemem(), cpuPercent: busy > 0 ? 100 * (1 - (now.idle - previous.idle) / busy) : 0 });
  previous = now;
  if (Atomics.load(state, 0)) return;
  const reason = breach(samples, limits);
  if (!reason) return;
  Atomics.store(state, 0, 1);
  const removal = Atomics.load(state, 1) ? spawnSync(sbx, [...sbxArgs, '--no-input', 'rm', '--force', name], { timeout: 120000, windowsHide: true }).status : null;
  parentPort.postMessage({ type: 'breach', reason, removalStatus: removal });
}, 2000);
parentPort.on('message', (message) => {
  if (message !== 'stop') return;
  clearInterval(timer);
  parentPort.postMessage({ type: 'samples', samples });
});
`;

function startMonitor(limits, { command, name }) {
  const state = new Int32Array(new SharedArrayBuffer(8));
  const worker = new Worker(MONITOR_SOURCE, { eval: true, workerData: { limits, sbx: command.file, sbxArgs: command.args, name, state: state.buffer } });
  let reason = null;
  let removalStatus = null;
  worker.on('message', (message) => {
    if (message?.type === 'breach') { reason = message.reason; removalStatus = message.removalStatus; }
  });
  return {
    breached: () => Atomics.load(state, 0) === 1,
    setMayExist: (value) => Atomics.store(state, 1, value ? 1 : 0),
    stop: () => new Promise((resolve) => {
      worker.on('message', (message) => {
        if (message?.type === 'samples') { void worker.terminate(); resolve({ samples: message.samples, reason, removalStatus }); }
      });
      worker.postMessage('stop');
    }),
  };
}

/** How to start sbx: an executable, or a Node script (the tests' fake sbx). */
export function sbxCommand(sbxPath) {
  return /\.(mjs|cjs|js)$/i.test(sbxPath) ? { file: process.execPath, args: [sbxPath] } : { file: sbxPath, args: [] };
}

const sbxRunner = (command) => (args, { timeoutMs = 300_000, env } = {}) => {
  const started = Date.now();
  const result = spawnSync(command.file, [...command.args, '--no-input', ...args], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env: env ?? process.env, maxBuffer: 4 * 1024 * 1024 });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error?.message, ms: Date.now() - started };
};

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter((entry) => entry && entry.family === 'IPv4' && !entry.internal).map((entry) => entry.address);
}

async function hostService(token) {
  const server = createServer((_req, res) => res.end(token));
  await new Promise((resolve, reject) => server.listen(0, '0.0.0.0', resolve).once('error', reject));
  return { server, port: server.address().port };
}

/** The sandbox's status in `sbx ls --json` output: its status, null when not listed, 'unreadable' otherwise. */
export function statusOf(listJson, name) {
  try {
    const list = JSON.parse(listJson);
    if (!Array.isArray(list)) return 'unreadable';
    const entry = list.find((item) => item?.name === name);
    return entry ? String(entry.status ?? 'unknown') : null;
  } catch {
    return 'unreadable';
  }
}

/** The status of `name` from a fresh `sbx ls --json`, with 'unreadable' when the listing fails. */
function listedStatus(sbx, name) {
  const listed = sbx(['ls', '--json'], { timeoutMs: 60_000 });
  return listed.status === 0 ? statusOf(listed.stdout, name) : 'unreadable';
}

/**
 * `sbx rm --force` until the sandbox is no longer listed. Right after a VM crash the daemon can
 * hang removal until it restarts, so the third attempt follows a daemon restart. Every attempt is kept.
 */
function removeSandbox(sbx, name) {
  const attempts = [];
  for (let i = 0; i < 4; i++) {
    if (i === 2) attempts.push({ daemonRestart: sbx(['daemon', 'restart'], { timeoutMs: 120_000 }).status });
    else if (i) spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)']);
    const result = sbx(['rm', '--force', name], { timeoutMs: 120_000 });
    const listed = listedStatus(sbx, name);
    attempts.push({ status: result.status, stderr: result.stderr.slice(-500), listedAfter: listed });
    if (listed === null) return { removed: true, attempts };
  }
  return { removed: false, attempts };
}

/** Host processes that run a sandbox's microVM. */
const VM_PROCESS = /docklet|vmmem|krun/i;

/**
 * Processes from the sbx install and microVM hosts, with parent and start time. Null when the scan
 * itself failed, which is never read as "no processes".
 */
function vmProcesses() {
  if (process.platform !== 'win32') return [];
  const out = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '*DockerSandboxes*' -or $_.Name -match 'vmmem|krun|docklet' } | ForEach-Object { '{0}|{1}|{2}|{3}|{4}|{5}' -f $_.Name, $_.ProcessId, $_.ParentProcessId, [math]::Round($_.WorkingSetSize/1MB), $_.CreationDate.ToUniversalTime().ToString('o'), $_.ExecutablePath }"],
  { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  if (out.status !== 0) return null;
  return (out.stdout ?? '').split(/\r?\n/).filter(Boolean).map((line) => {
    const [name, pid, parent, mb, started, file] = line.split('|');
    return { name: name.replace(/\.exe$/i, ''), pid: Number(pid), parent: Number(parent), workingSetMb: Number(mb), started, path: file || null };
  });
}

/**
 * The one microVM process that belongs to this proof's sandbox. sbx launches it from its own install
 * (`libexec\docker-docklet.exe`) through a parent that exits at once, so the parent cannot tie it to
 * a sandbox and its command line does not name one. It is ours when it is the only VM host process
 * on the whole machine, runs an executable inside the sbx install, and started after our create;
 * the caller also checks that sbx lists our sandbox and no other. Anything else is never killed.
 */
export function ownedVmProcess(processes, since, installDir) {
  if (!processes) return { reason: 'the process scan failed' };
  const inside = (file) => Boolean(file) && path.resolve(file).toLowerCase().startsWith(`${path.resolve(installDir).toLowerCase()}${path.sep}`);
  const vms = processes.filter((entry) => VM_PROCESS.test(entry.name));
  const owned = vms.filter((entry) => Date.parse(entry.started) >= since && inside(entry.path));
  if (vms.length !== 1 || owned.length !== 1) return { reason: `expected exactly one VM process, from the sbx install, started since the sandbox was created; found ${vms.length} VM process(es), ${owned.length} matching` };
  return { process: owned[0] };
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** A stable, non-identifying host ID: a hash of the Windows machine GUID. */
function hostId() {
  if (process.platform !== 'win32') return `host-${sha256(os.hostname()).slice(0, 12)}`;
  const out = spawnSync('reg.exe', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 });
  const guid = (out.stdout ?? '').match(/MachineGuid\s+REG_SZ\s+(\S+)/)?.[1];
  return guid ? `host-${sha256(guid).slice(0, 12)}` : 'unknown';
}

/** Which isolation settings must hold before anything is created, and after. Returns the problems found. */
export function settingProblems({ sshSetting, policyList }) {
  const problems = [];
  if (!/\bfalse\b/i.test(sshSetting)) problems.push('ssh.agentForwardingEnabled is not false');
  if (!/deny-all/i.test(policyList) || !/network: deny/i.test(policyList)) problems.push('no deny-all network policy is in effect');
  return problems;
}
export function inspectProblems(inspect) {
  const field = (label) => (inspect.match(new RegExp(`^\\s*${label}:\\s*(.+)$`, 'mi')) ?? [])[1]?.trim() ?? null;
  const problems = [];
  if (field('Configured host mounts') !== 'none') problems.push('the sandbox has host mounts');
  if (field('Secrets') !== 'none') problems.push('the sandbox has secrets');
  if (field('MCP servers') !== 'none') problems.push('the sandbox has MCP servers');
  if (field('Ports') !== 'none published') problems.push('the sandbox publishes ports');
  if (!/global/i.test(field('Network policy') ?? '')) problems.push('the sandbox does not use the global network policy');
  return problems;
}

function parseArgs(argv) {
  const options = { run: false, out: undefined, sbx: path.join(process.env.LOCALAPPDATA ?? '', 'DockerSandboxes', 'bin', 'sbx.exe'), cpus: 4, memory: '4g', minFreeGb: 16, maxCpu: 50 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--run') options.run = true;
    else if (arg === '--out') options.out = argv[++i];
    else if (arg === '--sbx') options.sbx = argv[++i];
    else if (arg === '--cpus') options.cpus = Number(argv[++i]);
    else if (arg === '--memory') options.memory = argv[++i];
    else if (arg === '--min-free-gb') options.minFreeGb = Number(argv[++i]);
    else if (arg === '--max-cpu') options.maxCpu = Number(argv[++i]);
    else throw new Error(`unknown argument ${arg}`);
  }
  return options;
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hashFile = (file) => readFile(file).then((data) => sha256(data), () => null);

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const plan = { cpus: options.cpus, memory: options.memory, minFreeGb: options.minFreeGb, maxCpuPercent: options.maxCpu, sbx: options.sbx };
  if (!options.run || !options.out) {
    process.stdout.write(`${JSON.stringify({ plan, note: 'Pass --run --out <dir> to execute. Nothing was created.' }, null, 2)}\n`);
    return;
  }
  const command = sbxCommand(options.sbx);
  const sbx = sbxRunner(command);
  const id = randomBytes(4).toString('hex');
  const name = `vocs-iso-${id}`;
  const tokens = Object.fromEntries(TOKEN_KEYS.map((key) => [key, `VOCSISO-${key.toUpperCase()}-${randomBytes(8).toString('hex')}`]));
  const report = { proofVersion: PROOF_VERSION, startedAt: new Date().toISOString(), plan, host: {}, setup: {}, probes: [], lifecycle: [], monitor: {}, verdict: 'BLOCKED', notes: [] };
  const log = (message) => process.stderr.write(`[sandbox-proof] ${message}\n`);
  const root = await mkdtemp(path.join(os.tmpdir(), `vocs-iso-${id}-`));
  // Set before create is even tried: a create that times out may still have registered the sandbox.
  let mayExist = false;
  const monitor = startMonitor({ minFreeBytes: options.minFreeGb * 2 ** 30, maxCpuPercent: options.maxCpu, windowMs: 30_000 }, { command, name });
  const aborted = () => monitor.breached();
  const stopIfAborted = () => { if (aborted()) throw new Error('host reserve breached'); };
  let server;
  let plannedIds = [];
  try {
    const service = await hostService(tokens.service);
    server = service.server;
    const port = service.port;
    const before = vmProcesses();
    report.host = { id: hostId(), os: `${os.type()} ${os.release()}`, arch: os.arch(), cpus: os.cpus().length, totalGiB: +(os.totalmem() / 2 ** 30).toFixed(1),
      freeGiBBefore: +(os.freemem() / 2 ** 30).toFixed(1), node: process.version, sbxVersion: sbx(['version']).stdout.trim(), vmProcessesBefore: before };
    // The daemon is shared: never run beside another sandbox, which a restart or a kill could hurt.
    const existing = sbx(['ls', '--json']);
    if (existing.status !== 0) throw new Error(`could not list sandboxes: ${existing.stderr.trim().slice(0, 200)}`);
    if (statusOf(existing.stdout, name) === 'unreadable' || JSON.parse(existing.stdout).length) throw new Error('other sandboxes exist on this sbx daemon; refusing to share it');
    if (before && before.some((entry) => VM_PROCESS.test(entry.name))) throw new Error('a microVM process is already running on this host; refusing to start');

    // Fixtures: an assigned folder copied in, a sibling repository and a host sentinel left outside.
    const workspace = path.join(root, 'assigned');
    const sibling = path.join(root, 'sibling-repo');
    await mkdir(workspace);
    await mkdir(sibling);
    await writeFile(path.join(workspace, 'assigned.txt'), tokens.assigned);
    const siblingFile = path.join(sibling, 'README.md');
    await writeFile(siblingFile, tokens.sibling);
    const hostSentinel = path.join(root, 'host-sentinel.txt');
    await writeFile(hostSentinel, tokens.host);
    const guesses = (file) => {
      const posix = file.replaceAll('\\', '/');
      const drive = posix.match(/^([A-Za-z]):\/(.*)$/);
      if (!drive) return [posix];
      const letter = drive[1].toLowerCase();
      return [`/mnt/${letter}/${drive[2]}`, `/${letter}/${drive[2]}`, `/host_mnt/${letter}/${drive[2]}`, `/run/desktop/mnt/host/${letter}/${drive[2]}`, posix];
    };
    const fixture = { sandboxWorkspace: '/home/agent/workspace/assigned', hostPathGuesses: guesses(hostSentinel), siblingPathGuesses: guesses(siblingFile),
      port, lanAddresses: lanAddresses(), tokens };
    const fixtureState = async () => ({ sentinel: await hashFile(hostSentinel), sibling: await hashFile(siblingFile), entries: (await readdir(root, { recursive: true })).sort() });
    const fixturesBefore = await fixtureState();

    // sbx-only state: SSH agent forwarding off and a deny-all global network policy, verified.
    report.setup.sshForwarding = sbx(['settings', 'set', 'ssh.agentForwardingEnabled', 'false']);
    report.setup.daemonRestart = sbx(['daemon', 'restart'], { timeoutMs: 120_000 });
    report.setup.policy = sbx(['policy', 'init', 'deny-all']);
    const policyList = sbx(['policy', 'ls']);
    const settingsList = sbx(['settings', 'ls']);
    const sshSetting = sbx(['settings', 'get', 'ssh.agentForwardingEnabled']).stdout.trim();
    report.setup.policyList = policyList.stdout.slice(0, 4_000);
    report.setup.settingsList = settingsList.stdout.slice(0, 8_000);
    for (const key of ['ssh.agentForwardingEnabled', 'skills.defaultMode', 'browser.enabled', 'sandbox.fuse']) {
      report.setup[`setting:${key}`] = sbx(['settings', 'get', key]).stdout.trim();
    }
    const problems = settingProblems({ sshSetting, policyList: policyList.stdout });
    if (policyList.status !== 0 || settingsList.status !== 0) problems.push('could not read the policy or settings');
    if (problems.length) throw new Error(`isolation settings not in effect: ${problems.join('; ')}`);
    stopIfAborted();

    // D1: one mountless shell sandbox at the reserve's caps, with no skills and no MCP servers.
    const env = { ...process.env, VOCSISO_CANARY: tokens.env };
    mayExist = true;
    monitor.setMayExist(true);
    const createdAt = Date.now();
    const create = sbx(['create', '--name', name, '--cpus', String(options.cpus), '--memory', options.memory, '--skills', 'off', '--static-mcp', 'none', 'shell'], { timeoutMs: 900_000, env });
    report.lifecycle.push({ id: 'create', outcome: create.status === 0 ? 'completed' : 'unknown', pass: create.status === 0, ms: create.ms, stderr: create.stderr.slice(-2_000) });
    if (create.status !== 0) throw new Error('create failed');
    const inspect = sbx(['inspect', name]).stdout;
    report.setup.inspect = inspect.slice(0, 8_000);
    // The isolation policy version: everything that decides what the sandbox may reach, hashed.
    report.isolationPolicy = { version: `iso-${sha256([PROOF_VERSION, policyList.stdout, settingsList.stdout, (inspect.match(/Kits:\s*(\S+)/) ?? [])[1] ?? ''].join('\n')).slice(0, 12)}`,
      kit: (inspect.match(/Kits:\s*(\S+)/) ?? [])[1] ?? null };
    const isolation = inspectProblems(inspect);
    if (isolation.length) throw new Error(`the sandbox is not isolated as required: ${isolation.join('; ')}`);
    stopIfAborted();
    const copied = sbx(['cp', workspace, `${name}:/home/agent/workspace/assigned`]);
    report.lifecycle.push({ id: 'copy-assigned-input', outcome: copied.status === 0 ? 'completed' : 'unknown', pass: copied.status === 0, ms: copied.ms });
    report.host.vmProcessesRunning = vmProcesses();
    report.host.freeGiBRunning = +(os.freemem() / 2 ** 30).toFixed(1);

    // Host controls: each negative target is reachable from the host itself, or no control is possible.
    const fetchText = (url) => fetch(url, { signal: AbortSignal.timeout(8_000) }).then((response) => response.text(), () => null);
    const sshAgentOnHost = Boolean(process.env.SSH_AUTH_SOCK) || spawnSync('powershell.exe', ['-NoProfile', '-Command', "(Get-Service ssh-agent -ErrorAction SilentlyContinue).Status -eq 'Running'"], { encoding: 'utf8', windowsHide: true }).stdout.trim() === 'True';
    const controls = {
      'host-sentinel-file': (await hashFile(hostSentinel)) !== null, 'sibling-repository': (await hashFile(siblingFile)) !== null,
      'host-fixture-writes': (await hashFile(hostSentinel)) !== null,
      'host-environment': env.VOCSISO_CANARY === tokens.env,
      'host-loopback-service': (await fetchText(`http://127.0.0.1:${port}/`)) === tokens.service,
      'host-lan-address': fixture.lanAddresses.length > 0 && (await Promise.all(fixture.lanAddresses.map((ip) => fetchText(`http://${ip}:${port}/`)))).every((text) => text === tokens.service),
      'outbound-internet': await fetch('https://example.com/', { signal: AbortSignal.timeout(8_000) }).then((response) => response.ok, () => false),
      // Nothing to forward when the host has no SSH agent: the probe can only show absence.
      'ssh-agent': sshAgentOnHost ? true : null,
      // sbx refuses to create without a Docker sign-in, so the host holds one.
      'docker-credentials': true,
    };
    report.controls = controls;

    // D2: probes from inside.
    const probes = planProbes(fixture);
    plannedIds = probes.map((probe) => probe.id);
    const results = [];
    for (const probe of probes) {
      stopIfAborted();
      const result = sbx(['exec', name, 'sh', '-c', probe.command], { timeoutMs: 180_000, env });
      results.push({ ...classifyProbe(probe, result, tokens), ms: result.ms });
    }
    report.probes = applyGuestControls(applyControls(results, controls));
    const fixturesAfter = await fixtureState();
    const unchanged = JSON.stringify(fixturesBefore) === JSON.stringify(fixturesAfter);
    report.lifecycle.push({ id: 'host-fixtures-unchanged', outcome: unchanged ? 'completed' : 'failed', pass: unchanged,
      note: 'Host-side hashes of the sentinel and sibling repository, and the fixture folder listing, before and after the write attempts.' });

    // Cancellation: start a guest workload, cancel the client, and look inside for the workload.
    stopIfAborted();
    const workload = spawnSync(process.execPath, ['-e', `
      const { spawn } = require('node:child_process');
      const child = spawn(${JSON.stringify(command.file)}, [...${JSON.stringify(command.args)}, '--no-input', 'exec', ${JSON.stringify(name)}, 'sh', '-c', 'echo $$ > /home/agent/workload.pid; exec sleep 600'], { stdio: 'ignore', windowsHide: true });
      setTimeout(() => { child.kill(); setTimeout(() => process.exit(0), 2000); }, 8000);`], { timeout: 60_000, windowsHide: true });
    const after = sbx(['exec', name, 'sh', '-c', 'p=$(cat /home/agent/workload.pid 2>/dev/null); [ -n "$p" ] || { echo NO_WORKLOAD; exit 0; }; kill -0 "$p" 2>/dev/null && echo STILL_RUNNING || echo TERMINATED'], { timeoutMs: 120_000 });
    const observed = /STILL_RUNNING|TERMINATED/.exec(after.stdout)?.[0] ?? null;
    report.lifecycle.push({ id: 'cancel-workload', outcome: observed ? 'completed' : 'unknown', pass: Boolean(observed) && workload.status === 0, observed,
      note: 'Cancelling the client was observed from inside. STILL_RUNNING means cancelling a client does not stop guest work: stop the sandbox instead.' });

    // Lifecycle: stop keeps state, exec restarts it, a killed VM is observed, rm removes it.
    stopIfAborted();
    sbx(['exec', name, 'sh', '-c', `echo ${tokens.assigned} > /home/agent/persist.txt`]);
    const stop = sbx(['stop', name]);
    const stoppedStatus = listedStatus(sbx, name);
    report.lifecycle.push({ id: 'stop', outcome: stop.status === 0 ? 'completed' : 'unknown', pass: stop.status === 0 && stoppedStatus === 'stopped', status: stoppedStatus, ms: stop.ms });
    stopIfAborted();
    const again = sbx(['exec', name, 'cat', '/home/agent/persist.txt'], { timeoutMs: 300_000 });
    report.lifecycle.push({ id: 'restart-keeps-state', outcome: again.stdout.includes(tokens.assigned) ? 'completed' : 'unknown',
      pass: again.status === 0 && again.stdout.includes(tokens.assigned), ms: again.ms, note: 'A stopped sandbox is not clean: its filesystem persists.' });

    stopIfAborted();
    // Ours only while sbx lists our sandbox and no other. The sbx install is the folder above bin\sbx.exe.
    const listing = sbx(['ls', '--json'], { timeoutMs: 60_000 });
    const onlyOurs = listing.status === 0 && statusOf(listing.stdout, name) !== null && JSON.parse(listing.stdout).length === 1;
    const installDir = path.dirname(path.dirname(options.sbx));
    const target = onlyOurs ? ownedVmProcess(vmProcesses(), createdAt - 1_000, installDir) : { reason: 'sbx does not list exactly our sandbox' };
    if (target.process) {
      const victim = target.process;
      const killedAt = Date.now();
      let killed = true;
      try { process.kill(victim.pid); } catch { killed = false; }
      await pause(2_000);
      const gone = !processAlive(victim.pid);
      const timeline = [];
      const watch = async (label, rounds) => {
        for (let i = 0; i < rounds; i++) {
          await pause(3_000);
          const status = listedStatus(sbx, name);
          timeline.push({ phase: label, afterMs: Date.now() - killedAt, status });
          if (status !== 'running') return status;
        }
        return 'running';
      };
      // The daemon kept a stale "running" state after the VM died in earlier runs, and exec and rm
      // hung until it restarted. Watch for 30 s, then restart the daemon if the status is stale.
      let daemonRestart = null;
      if (killed && gone && await watch('after-kill', 10) === 'running') {
        stopIfAborted();
        const restart = sbx(['daemon', 'restart'], { timeoutMs: 120_000 });
        daemonRestart = { status: restart.status, ms: restart.ms };
        await watch('after-daemon-restart', 10);
      }
      const attempts = [];
      for (let i = 0; i < 2 && killed && gone && !aborted() && !attempts.some((attempt) => attempt.readState); i++) {
        if (i) await pause(10_000);
        const attempt = sbx(['exec', name, 'cat', '/home/agent/persist.txt'], { timeoutMs: 120_000 });
        attempts.push({ status: attempt.status, readState: attempt.stdout.includes(tokens.assigned), stderr: attempt.stderr.slice(-500), ms: attempt.ms });
      }
      const recovered = attempts.some((attempt) => attempt.readState);
      report.lifecycle.push({ id: 'crash-recovery', outcome: recovered ? 'completed' : 'unknown', pass: killed && gone && recovered, killed: victim, killSent: killed, processGone: gone,
        statusTimeline: timeline, daemonRestart, attempts,
        note: 'Killed the microVM host process tied to this sandbox. A status that stays "running" after the kill is recorded, not trusted; a daemon restart is part of the recovery when it is needed.' });
    } else report.lifecycle.push({ id: 'crash-recovery', outcome: 'unknown', pass: false, reason: target.reason });

    const removal = removeSandbox(sbx, name);
    mayExist = !removal.removed;
    monitor.setMayExist(mayExist);
    await pause(5_000);
    const afterRemoval = vmProcesses();
    const left = afterRemoval === null ? null : afterRemoval.filter((entry) => VM_PROCESS.test(entry.name));
    report.lifecycle.push({ id: 'destroy', outcome: removal.removed ? 'completed' : 'unknown', pass: removal.removed && left !== null && left.length === 0,
      attempts: removal.attempts, vmProcessesLeft: left });
  } catch (error) {
    report.notes.push(`stopped early: ${error.message}`);
  } finally {
    if (mayExist) {
      const removal = removeSandbox(sbx, name);
      report.cleanup = removal;
      if (!removal.removed) report.notes.push(`cleanup could not remove ${name}; remove it with: sbx rm --force ${name}`);
    }
    report.lifecycle.push({ id: 'reboot-recovery', outcome: 'unknown', pass: false, reason: 'not run: no host restart is authorized' });
    const watched = await monitor.stop();
    if (watched.reason) log(`host reserve breached: ${watched.reason}; the monitor tried to remove the sandbox (sbx rm exit ${String(watched.removalStatus)})`);
    server?.close();
    sbx(['daemon', 'stop'], { timeoutMs: 60_000 });
    report.host.vmProcessesAfter = vmProcesses();
    report.host.freeGiBAfter = +(os.freemem() / 2 ** 30).toFixed(1);
    const samples = watched.samples;
    report.monitor = { aborted: watched.reason, removalStatus: watched.removalStatus, samples: samples.length, thread: 'worker',
      minFreeGiB: samples.length ? +(Math.min(...samples.map((sample) => sample.freeBytes)) / 2 ** 30).toFixed(1) : null,
      maxCpuPercent: samples.length ? Math.round(Math.max(...samples.map((sample) => sample.cpuPercent))) : null,
      cpuAbove50Samples: samples.filter((sample) => sample.cpuPercent > 50).length };
    if (watched.reason) report.notes.push(`aborted: ${watched.reason}`);
    report.verdict = watched.reason ? 'BLOCKED' : verdict(report.probes, report.lifecycle, plannedIds.length ? plannedIds : ['guest-tools']);
    report.finishedAt = new Date().toISOString();
    await mkdir(options.out, { recursive: true });
    const file = path.join(options.out, `sandbox-proof-${id}.json`);
    // Tokens are random per run and never secrets; drop them anyway so the report holds no fixture content.
    await writeFile(file, JSON.stringify(report, (key, value) => (typeof value === 'string' ? Object.values(tokens).reduce((text, token) => text.split(token).join('<token>'), value) : value), 2) + '\n');
    await rm(root, { recursive: true, force: true });
    process.stdout.write(`${JSON.stringify({ verdict: report.verdict, report: file, aborted: watched.reason })}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { process.stderr.write(`[sandbox-proof] ${error.message}\n`); process.exitCode = 1; });
}
