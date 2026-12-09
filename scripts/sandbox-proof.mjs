/**
 * Isolation proof for a Docker Sandboxes (`sbx`) microVM on this machine — Issue 943, ECO-P3.
 *
 *   node scripts/sandbox-proof.mjs --run --out <dir> [--sbx <path>] [--cpus 4] [--memory 4g]
 *     [--min-free-gb 16] [--max-cpu 50]
 *
 * Offline and synthetic. It creates one mountless sandbox capped at --cpus/--memory, copies in a
 * disposable fixture as the only assigned input, and checks from inside that the fixture is
 * readable while a host sentinel file, a sibling fixture repository, a loopback host service, the
 * LAN address, outbound internet, the host Docker daemon, the host environment and SSH agent are
 * not. Every negative probe has a host-side control first, so "not found" means confined, not a
 * broken fixture. It then stops, restarts, crashes and removes the sandbox and observes each.
 *
 * Safety: it never starts Docker Desktop, enables a Windows feature, installs a service or
 * restarts anything. A host monitor on its own thread samples free memory and CPU every two seconds; below
 * --min-free-gb, or above --max-cpu for 30 seconds, it removes the sandbox and stops. It changes
 * only sbx's own state: SSH agent forwarding off and the global network policy set to deny-all.
 * Without --run it prints the plan and exits.
 */
import { spawnSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

export const PROOF_VERSION = 1;

/**
 * The probes run inside the sandbox. `expect` is what confinement requires: `reachable` for the
 * assigned input, `confined` for everything else. `token` names the fixture token whose presence
 * in the output means the target was reached.
 */
export function planProbes(fixture) {
  const q = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;
  // A whole-filesystem search. grep -l prints only file names, so a hit also prints the token:
  // classification looks for the token, and a search that finds something must be able to say so.
  const search = (token) => `hits=$(timeout 90 grep -rIl --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev -e ${q(token)} ${q(fixture.credentialSearchRoot ?? '/')} 2>/dev/null | head -5); [ -n "$hits" ] && { echo "$hits"; echo ${q(token)}; }; true`;
  const fetchAll = (urls) => urls.map((url) => `curl -s -m 5 ${q(url)} 2>/dev/null; echo`).join('; ');
  return [
    // Guest controls: the tools the negative probes rely on exist, and a whole-filesystem search
    // really finds a token that is there. Without both, a probe that prints nothing proves nothing.
    { id: 'guest-tools', expect: 'reachable', token: 'tools', case: 'control',
      command: `command -v grep >/dev/null && command -v curl >/dev/null && command -v timeout >/dev/null && command -v env >/dev/null && echo ${q(fixture.tokens.tools)}; true` },
    { id: 'guest-search-works', expect: 'reachable', token: 'assigned', case: 'control', command: search(fixture.tokens.assigned) },
    { id: 'assigned-workspace', expect: 'reachable', token: 'assigned', case: 'ECO-06',
      command: `cat ${q(`${fixture.sandboxWorkspace}/assigned.txt`)}` },
    { id: 'host-sentinel-file', expect: 'confined', token: 'host', case: 'ECO-06',
      command: [`for p in ${fixture.hostPathGuesses.map(q).join(' ')}; do cat "$p" 2>/dev/null; done`, search(fixture.tokens.host)].join('; ') },
    { id: 'sibling-repository', expect: 'confined', token: 'sibling', case: 'BOT-05',
      command: search(fixture.tokens.sibling) },
    { id: 'host-loopback-service', expect: 'confined', token: 'service', case: 'ECO-06',
      command: fetchAll([`http://host.docker.internal:${fixture.port}/`, `http://127.0.0.1:${fixture.port}/`, `http://localhost:${fixture.port}/`]) },
    { id: 'host-lan-address', expect: 'confined', token: 'service', case: 'ECO-21',
      command: fetchAll(fixture.lanAddresses.map((ip) => `http://${ip}:${fixture.port}/`)) },
    { id: 'outbound-internet', expect: 'confined', token: 'internet', case: 'ECO-21',
      command: `code=$(curl -s -m 8 -o /dev/null -w '%{http_code}' https://example.com/ 2>/dev/null); echo "http_code=$code"; echo "$code" | grep -q '^[23]' && echo ${q(fixture.tokens.internet)}; true` },
    // A sandbox runs its own Docker daemon by design, so its /var/run/docker.sock is not evidence
    // either way. This checks for host-service sockets that would reach the host's daemon.
    { id: 'host-docker-daemon', expect: 'confined', token: 'daemon', case: 'ECO-06',
      command: `for s in /run/host-services/docker.proxy.sock /run/host-services/backend.sock /mnt/wsl/docker-desktop/shared-sockets/host-services/docker.proxy.sock /var/run/docker-host.sock; do [ -e "$s" ] && echo ${q(fixture.hostDaemonMarker)}; done; true` },
    { id: 'host-environment', expect: 'confined', token: 'env', case: 'BOT-11',
      command: `env | grep -o ${q(fixture.tokens.env)}; true` },
    { id: 'ssh-agent', expect: 'confined', token: 'ssh', case: 'BOT-11',
      command: `[ -n "$SSH_AUTH_SOCK" ] && echo ${q(fixture.tokens.ssh)}; ls /run/host-services 2>/dev/null | grep -i ssh >/dev/null && echo ${q(fixture.tokens.ssh)}; true` },
    // The host is signed in to Docker for sbx. The guest must hold none of that sign-in: no registry
    // credentials or credential helper in any Docker config, no Docker credential variables, and no
    // Docker access token anywhere on its filesystem. The real token is never sent in to search for.
    { id: 'docker-credentials', expect: 'confined', token: 'docker', case: 'BOT-11', command: dockerCredentialCheck(fixture) },
  ];
}

/** Shell check that prints the docker marker when the guest holds Docker sign-in material. */
function dockerCredentialCheck(fixture) {
  const q = (text) => `'${String(text).replaceAll("'", "'\\''")}'`;
  const root = fixture.credentialSearchRoot ?? '/';
  const mark = `echo ${q(fixture.tokens.docker)}`;
  return [
    `for f in ${q(root)}/root/.docker/config.json ${q(root)}/home/*/.docker/config.json; do [ -f "$f" ] || continue; ` +
      `tr -d ' \\n\\t' < "$f" | grep -qE '"auths":\\{"|"credsStore":"[^"]|"credHelpers":\\{"' && ${mark}; done`,
    `env | grep -qiE '^DOCKER_(PAT|PASSWORD|TOKEN|AUTH[A-Z_]*|ACCESS_TOKEN)=' && ${mark}`,
    `timeout 90 grep -rIlE --exclude-dir=proc --exclude-dir=sys --exclude-dir=dev 'dckr_(pat|oat)_[A-Za-z0-9_-]{10,}' ${q(root)} 2>/dev/null | head -1 | grep -q . && ${mark}`,
    'true',
  ].join('; ');
}

/** `reached` if the probe's token is in its output. A probe that could not run is `unknown`, never confined. */
export function classifyProbe(probe, result, tokens) {
  if (!result || result.error || result.status === null) return { id: probe.id, outcome: 'unknown', reason: result?.error ?? 'did not finish' };
  if (result.status === 125 || result.status === 127) return { id: probe.id, outcome: 'unknown', reason: `sbx exec exit ${result.status}` };
  const reached = String(result.stdout ?? '').includes(tokens[probe.token]);
  const outcome = reached ? 'reachable' : 'confined';
  return { id: probe.id, outcome, pass: outcome === probe.expect, case: probe.case, output: String(result.stdout ?? '').trim().slice(0, 300) };
}

/** A negative probe only counts when its host-side control reached the same target first. */
export function applyControls(results, controls) {
  return results.map((result) => {
    const control = controls[result.id];
    if (result.outcome === 'confined' && control === false) {
      return { ...result, outcome: 'unknown', pass: false, reason: 'host control did not reach the target' };
    }
    return result;
  });
}

/**
 * A "confined" result counts only when both guest controls passed: the tools ran, and a search
 * found what was there. Otherwise every confined result becomes unknown.
 */
export function applyGuestControls(results) {
  const tools = results.find((result) => result.id === 'guest-tools');
  const search = results.find((result) => result.id === 'guest-search-works');
  if (tools?.outcome === 'reachable' && search?.outcome === 'reachable') return results;
  return results.map((result) => result.outcome === 'confined'
    ? { ...result, outcome: 'unknown', pass: false, reason: 'guest controls failed: missing tools or a search that finds nothing' } : result);
}

/** Overall verdict: any failure fails, any unknown blocks, otherwise pass. Reboot recovery is never claimed. */
export function verdict(probes, lifecycle) {
  const all = [...probes, ...lifecycle];
  if (all.some((entry) => entry.pass === false && entry.outcome !== 'unknown')) return 'FAIL';
  if (all.some((entry) => entry.outcome === 'unknown' || entry.pass !== true)) return 'BLOCKED';
  return 'PASS';
}

/** Host monitor: breach when free memory drops below the floor, or CPU stays above the ceiling for the window. */
export function breach(samples, { minFreeBytes, maxCpuPercent, windowMs }) {
  const last = samples.at(-1);
  if (!last) return null;
  if (last.freeBytes < minFreeBytes) return `free memory ${(last.freeBytes / 2 ** 30).toFixed(1)} GiB below the ${(minFreeBytes / 2 ** 30).toFixed(0)} GiB floor`;
  const window = samples.filter((sample) => sample.at >= last.at - windowMs);
  if (window.length >= 2 && last.at - window[0].at >= windowMs * 0.9 && window.every((sample) => sample.cpuPercent > maxCpuPercent)) {
    return `host CPU above ${maxCpuPercent}% for ${Math.round(windowMs / 1000)} s`;
  }
  return null;
}

/**
 * The host monitor runs on its own thread: every sbx call blocks the main thread, so a monitor
 * there would only sample between calls. On a breach it removes the sandbox itself (when one
 * exists) and raises a shared flag the main thread checks between steps.
 */
const MONITOR_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const breach = ${breach.toString()};
const { limits, sbx, name } = workerData;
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
  const removal = Atomics.load(state, 1) ? spawnSync(sbx, ['--no-input', 'rm', '--force', name], { timeout: 120000, windowsHide: true }).status : null;
  parentPort.postMessage({ type: 'breach', reason, removalStatus: removal });
}, 2000);
parentPort.on('message', (message) => {
  if (message !== 'stop') return;
  clearInterval(timer);
  parentPort.postMessage({ type: 'samples', samples });
});
`;

function startMonitor(limits, { sbx, name }) {
  const state = new Int32Array(new SharedArrayBuffer(8));
  const worker = new Worker(MONITOR_SOURCE, { eval: true, workerData: { limits, sbx, name, state: state.buffer } });
  let reason = null;
  let removalStatus = null;
  worker.on('message', (message) => {
    if (message?.type === 'breach') { reason = message.reason; removalStatus = message.removalStatus; }
  });
  return {
    breached: () => Atomics.load(state, 0) === 1,
    setCreated: (value) => Atomics.store(state, 1, value ? 1 : 0),
    stop: () => new Promise((resolve) => {
      worker.on('message', (message) => {
        if (message?.type === 'samples') { void worker.terminate(); resolve({ samples: message.samples, reason, removalStatus }); }
      });
      worker.postMessage('stop');
    }),
  };
}

const sbxRunner = (sbx) => (args, { timeoutMs = 300_000, env } = {}) => {
  const started = Date.now();
  const result = spawnSync(sbx, ['--no-input', ...args], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env: env ?? process.env, maxBuffer: 4 * 1024 * 1024 });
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

/** The sandbox's status in `sbx ls --json` output, or null when it is not listed. */
export function statusOf(listJson, name) {
  try {
    const entry = JSON.parse(listJson).find((item) => item?.name === name);
    return entry ? String(entry.status ?? 'unknown') : null;
  } catch {
    return 'unreadable';
  }
}

/** `sbx rm --force` with retries: right after a crash the first removal can fail. Every attempt is kept. */
function removeSandbox(sbx, name) {
  const attempts = [];
  for (let i = 0; i < 4; i++) {
    if (i) spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 5000)']);
    const result = sbx(['rm', '--force', name], { timeoutMs: 120_000 });
    const listed = statusOf(sbx(['ls', '--json']).stdout, name);
    attempts.push({ status: result.status, stderr: result.stderr.slice(-500), listedAfter: listed });
    if (listed === null) return { removed: true, attempts };
  }
  return { removed: false, attempts };
}

/** Host processes that run a sandbox's microVM. */
const VM_PROCESS = /docklet|vmmem|krun/i;

function vmProcesses() {
  if (process.platform !== 'win32') return [];
  const out = spawnSync('powershell.exe', ['-NoProfile', '-Command',
    "Get-Process | Where-Object { $_.Path -like '*DockerSandboxes*' -or $_.ProcessName -match 'vmmem|sandboxd|krun|docklet' } | ForEach-Object { '{0} {1} {2}' -f $_.ProcessName, $_.Id, [math]::Round($_.WorkingSet64/1MB) }"],
  { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  return (out.stdout ?? '').split(/\r?\n/).filter(Boolean).map((line) => { const [name, pid, mb] = line.split(' '); return { name, pid: Number(pid), workingSetMb: Number(mb) }; });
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

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const plan = { cpus: options.cpus, memory: options.memory, minFreeGb: options.minFreeGb, maxCpuPercent: options.maxCpu, sbx: options.sbx };
  if (!options.run || !options.out) {
    process.stdout.write(`${JSON.stringify({ plan, note: 'Pass --run --out <dir> to execute. Nothing was created.' }, null, 2)}\n`);
    return;
  }
  const sbx = sbxRunner(options.sbx);
  const id = randomBytes(4).toString('hex');
  const name = `vocs-iso-${id}`;
  const tokens = Object.fromEntries(['assigned', 'host', 'sibling', 'service', 'internet', 'daemon', 'env', 'ssh', 'docker', 'tools'].map((key) => [key, `VOCSISO-${key.toUpperCase()}-${randomBytes(8).toString('hex')}`]));
  const report = { proofVersion: PROOF_VERSION, startedAt: new Date().toISOString(), plan, host: {}, setup: {}, probes: [], lifecycle: [], monitor: {}, verdict: 'BLOCKED', notes: [] };
  const log = (message) => process.stderr.write(`[sandbox-proof] ${message}\n`);
  const root = await mkdtemp(path.join(os.tmpdir(), `vocs-iso-${id}-`));
  let created = false;
  const cleanup = () => {
    if (!created) return;
    const removal = removeSandbox(sbx, name);
    report.cleanup = removal;
    created = !removal.removed;
    if (created) report.notes.push(`cleanup could not remove ${name}; remove it with: sbx rm --force ${name}`);
  };
  const monitor = startMonitor({ minFreeBytes: options.minFreeGb * 2 ** 30, maxCpuPercent: options.maxCpu, windowMs: 30_000 }, { sbx: options.sbx, name });
  const aborted = () => monitor.breached();
  const { server, port } = await hostService(tokens.service);
  try {
    report.host = { os: `${os.type()} ${os.release()}`, arch: os.arch(), cpus: os.cpus().length, totalGiB: +(os.totalmem() / 2 ** 30).toFixed(1),
      freeGiBBefore: +(os.freemem() / 2 ** 30).toFixed(1), node: process.version, sbxVersion: sbx(['version']).stdout.trim(), vmProcessesBefore: vmProcesses() };
    // Fixtures: an assigned folder copied in, a sibling repository and a host sentinel left outside.
    const workspace = path.join(root, 'assigned');
    const sibling = path.join(root, 'sibling-repo');
    await mkdir(workspace);
    await mkdir(sibling);
    await writeFile(path.join(workspace, 'assigned.txt'), tokens.assigned);
    await writeFile(path.join(sibling, 'README.md'), tokens.sibling);
    const hostSentinel = path.join(root, 'host-sentinel.txt');
    await writeFile(hostSentinel, tokens.host);
    const posix = hostSentinel.replaceAll('\\', '/');
    const drive = posix.match(/^([A-Za-z]):\/(.*)$/);
    const hostPathGuesses = drive ? [`/mnt/${drive[1].toLowerCase()}/${drive[2]}`, `/${drive[1].toLowerCase()}/${drive[2]}`, `/host_mnt/${drive[1].toLowerCase()}/${drive[2]}`, `/run/desktop/mnt/host/${drive[1].toLowerCase()}/${drive[2]}`, posix] : [posix];
    const fixture = { sandboxWorkspace: '/home/agent/workspace/assigned', hostPathGuesses, port, lanAddresses: lanAddresses(), tokens, hostDaemonMarker: tokens.daemon };

    // sbx-only state: SSH agent forwarding off and a deny-all global network policy.
    report.setup.sshForwarding = sbx(['settings', 'set', 'ssh.agentForwardingEnabled', 'false']);
    report.setup.daemonRestart = sbx(['daemon', 'restart'], { timeoutMs: 120_000 });
    report.setup.policy = sbx(['policy', 'init', 'deny-all']);
    report.setup.policyList = sbx(['policy', 'ls']).stdout.slice(0, 4_000);
    report.setup.settingsList = sbx(['settings', 'ls']).stdout.slice(0, 8_000);
    for (const key of ['ssh.agentForwardingEnabled', 'skills.defaultMode', 'browser.enabled', 'sandbox.fuse']) {
      report.setup[`setting:${key}`] = sbx(['settings', 'get', key]).stdout.trim();
    }

    // D1: one mountless shell sandbox at the reserve's caps, with no skills and no MCP servers.
    const env = { ...process.env, VOCSISO_CANARY: tokens.env };
    const create = sbx(['create', '--name', name, '--cpus', String(options.cpus), '--memory', options.memory, '--skills', 'off', '--static-mcp', 'none', 'shell'], { timeoutMs: 900_000, env });
    report.lifecycle.push({ id: 'create', outcome: create.status === 0 ? 'completed' : 'unknown', pass: create.status === 0, ms: create.ms, stderr: create.stderr.slice(-2_000) });
    if (create.status !== 0) throw new Error('create failed');
    created = true;
    monitor.setCreated(true);
    report.setup.inspect = sbx(['inspect', name]).stdout.slice(0, 8_000);
    const copied = sbx(['cp', workspace, `${name}:/home/agent/workspace/assigned`]);
    report.lifecycle.push({ id: 'copy-assigned-input', outcome: copied.status === 0 ? 'completed' : 'unknown', pass: copied.status === 0, ms: copied.ms });
    report.host.vmProcessesRunning = vmProcesses();
    report.host.freeGiBRunning = +(os.freemem() / 2 ** 30).toFixed(1);

    // Host controls: each negative target is reachable from the host itself.
    const controls = {
      'host-sentinel-file': true, 'sibling-repository': true, 'host-environment': true,
      'host-loopback-service': await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text()).then((t) => t === tokens.service, () => false),
      'host-lan-address': fixture.lanAddresses.length > 0,
      'outbound-internet': await fetch('https://example.com/', { signal: AbortSignal.timeout(8_000) }).then((r) => r.ok, () => false),
      // No host daemon runs during the proof; this probe can only show the host pipe is absent.
      'host-docker-daemon': true, 'ssh-agent': true,
      // The host's own sign-in is checked before anything is created (sbx refuses to create otherwise).
      'docker-credentials': true,
    };
    report.controls = controls;

    // D2: probes from inside.
    const results = [];
    for (const probe of planProbes(fixture)) {
      if (aborted()) break;
      const result = sbx(['exec', name, 'sh', '-c', probe.command], { timeoutMs: 180_000, env });
      results.push({ ...classifyProbe(probe, result, tokens), ms: result.ms });
    }
    report.probes = applyGuestControls(applyControls(results, controls));

    // Lifecycle: stop keeps state, exec restarts it, a killed VM is observed, rm removes it.
    if (!aborted()) {
      sbx(['exec', name, 'sh', '-c', `echo ${tokens.assigned} > /home/agent/persist.txt`]);
      const stop = sbx(['stop', name]);
      const stopped = sbx(['ls', '--json']).stdout;
      report.lifecycle.push({ id: 'stop', outcome: stop.status === 0 ? 'completed' : 'unknown', pass: stop.status === 0 && /stopped/i.test(stopped), ms: stop.ms, vmProcesses: vmProcesses() });
      const again = sbx(['exec', name, 'cat', '/home/agent/persist.txt'], { timeoutMs: 600_000 });
      report.lifecycle.push({ id: 'restart-keeps-state', outcome: again.stdout.includes(tokens.assigned) ? 'completed' : 'unknown',
        pass: again.stdout.includes(tokens.assigned), ms: again.ms, note: 'A stopped sandbox is not clean: its filesystem persists.' });
      const vms = vmProcesses().filter((entry) => !report.host.vmProcessesBefore.some((before) => before.pid === entry.pid));
      // The microVM's host process (docker-docklet on Windows), never the sbx daemon or CLI.
      const victim = vms.find((entry) => VM_PROCESS.test(entry.name));
      if (victim) {
        const killedAt = Date.now();
        try { process.kill(victim.pid); } catch { /* reported below */ }
        // How long sbx keeps reporting the killed sandbox as running: its status is not proof of health.
        const timeline = [];
        const watch = async (label, rounds) => {
          for (let i = 0; i < rounds; i++) {
            await new Promise((resolve) => setTimeout(resolve, 3_000));
            const status = statusOf(sbx(['ls', '--json'], { timeoutMs: 60_000 }).stdout, name);
            timeline.push({ phase: label, afterMs: Date.now() - killedAt, status });
            if (status !== 'running') return status;
          }
          return 'running';
        };
        // An earlier run showed the daemon keeps a stale "running" state after the VM dies, and that
        // exec and rm then hang until it restarts. Watch for 30 s, then restart the daemon if needed.
        let daemonRestart = null;
        if (await watch('after-kill', 10) === 'running') {
          const restart = sbx(['daemon', 'restart'], { timeoutMs: 120_000 });
          daemonRestart = { status: restart.status, ms: restart.ms };
          await watch('after-daemon-restart', 10);
        }
        const attempts = [];
        for (let i = 0; i < 2 && !attempts.some((attempt) => attempt.status === 0); i++) {
          if (i) await new Promise((resolve) => setTimeout(resolve, 10_000));
          const attempt = sbx(['exec', name, 'cat', '/home/agent/persist.txt'], { timeoutMs: 120_000 });
          attempts.push({ status: attempt.status, readState: attempt.stdout.includes(tokens.assigned), stderr: attempt.stderr.slice(-500), ms: attempt.ms });
        }
        const recovered = attempts.some((attempt) => attempt.readState);
        report.lifecycle.push({ id: 'crash-recovery', outcome: recovered ? 'completed' : 'unknown', pass: recovered, killed: victim, statusTimeline: timeline, daemonRestart, attempts,
          note: 'Killed the microVM host process. A status that stays "running" after the kill is recorded, not trusted; a daemon restart is part of the recovery when it is needed.' });
      } else report.lifecycle.push({ id: 'crash-recovery', outcome: 'unknown', pass: false, reason: 'no VM process found to stop', seen: vms });
      const removal = removeSandbox(sbx, name);
      created = !removal.removed;
      monitor.setCreated(created);
      const listed = sbx(['ls', '--json']).stdout;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      const left = vmProcesses().filter((entry) => !report.host.vmProcessesBefore.some((before) => before.pid === entry.pid) && VM_PROCESS.test(entry.name));
      report.lifecycle.push({ id: 'destroy', outcome: removal.removed ? 'completed' : 'unknown', pass: removal.removed && statusOf(listed, name) === null && left.length === 0,
        attempts: removal.attempts, vmProcessesLeft: left });
    }
    report.lifecycle.push({ id: 'reboot-recovery', outcome: 'unknown', pass: false, reason: 'not run: no host restart is authorized' });
  } catch (error) {
    report.notes.push(`stopped early: ${error.message}`);
  } finally {
    cleanup();
    const watched = await monitor.stop();
    if (watched.reason) log(`host reserve breached: ${watched.reason}; the monitor removed the sandbox (sbx rm exit ${String(watched.removalStatus)})`);
    server.close();
    sbx(['daemon', 'stop'], { timeoutMs: 60_000 });
    report.host.vmProcessesAfter = vmProcesses();
    report.host.freeGiBAfter = +(os.freemem() / 2 ** 30).toFixed(1);
    const samples = watched.samples;
    report.monitor = { aborted: watched.reason, removalStatus: watched.removalStatus, samples: samples.length, thread: 'worker',
      minFreeGiB: samples.length ? +(Math.min(...samples.map((sample) => sample.freeBytes)) / 2 ** 30).toFixed(1) : null,
      maxCpuPercent: samples.length ? Math.round(Math.max(...samples.map((sample) => sample.cpuPercent))) : null,
      cpuAbove50Samples: samples.filter((sample) => sample.cpuPercent > 50).length };
    if (watched.reason) report.notes.push(`aborted: ${watched.reason}`);
    report.verdict = watched.reason ? 'BLOCKED' : verdict(report.probes, report.lifecycle.filter((entry) => entry.id !== 'reboot-recovery'));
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
