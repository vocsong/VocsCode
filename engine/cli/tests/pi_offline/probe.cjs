// Installed before the Node bundle or as soon as Pi evaluates the probe extension.
const { execFileSync } = require('node:child_process');
const dns = require('node:dns');
const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const net = require('node:net');
const { join } = require('node:path');
const tls = require('node:tls');

function startTime() {
  if (process.platform === 'win32') {
    const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    // Keep the FILETIME as a string: it exceeds JavaScript's safe integer range.
    return execFileSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${process.pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToFileTimeUtc()`],
    { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
  }
  const stat = fs.readFileSync(`/proc/${process.pid}/stat`, 'utf8');
  return stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[19];
}

function isLoopback(host) {
  if (typeof host !== 'string') return false;
  const name = host.toLowerCase();
  if (name === 'localhost' || name === 'localhost.') return true;
  const ip = name.startsWith('[') && name.endsWith(']') ? name.slice(1, -1) : name;
  if (net.isIP(ip) === 4) return ip.startsWith('127.');
  if (net.isIP(ip) !== 6) return false;
  const ipv6 = new URL(`http://[${ip.split('%', 1)[0]}]/`).hostname;
  return ipv6 === '[::1]' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\]$/.test(ipv6);
}

function socketOptions(args) {
  // net.connect also forwards an already normalized [options, callback] array.
  const [first, host] = Array.isArray(args[0]) ? args[0] : args;
  if (first && typeof first === 'object') return first;
  if (typeof first === 'string' && !(Number(first) >= 0)) return { path: first };
  return { host: typeof host === 'string' ? host : undefined };
}

function localSocket(options) {
  if (options.path) {
    return process.platform === 'linux' || /^\\\\[.?]\\pipe\\/i.test(options.path);
  }
  return isLoopback(options.host || 'localhost');
}

function localTls(args) {
  const options = { ...socketOptions(args), ...(args[1] && typeof args[1] === 'object' ? args[1] : args[2]) };
  return options.socket ? isLoopback(options.socket.remoteAddress) : localSocket(options);
}

// Canary calls prove the hooks record and classify a non-loopback destination. Each one is
// rejected by Node's own argument validation before any socket or resolver work starts, so no
// packet or lookup leaves the machine.
const CANARY_HOST = '192.0.2.1'; // TEST-NET-1 (RFC 5737), never routed
let canary = false;

function selfCheck() {
  canary = true;
  try {
    try { new net.Socket().connect({ host: CANARY_HOST, port: -1 }); } catch { /* ERR_SOCKET_BAD_PORT */ }
    try { dns.lookup(CANARY_HOST, { family: 7 }, () => {}); } catch { /* ERR_INVALID_ARG_VALUE */ }
  } finally {
    canary = false;
  }
}

function install(dir) {
  const calls = join(dir, 'network.ndjson');
  fs.writeFileSync(calls, '');
  const hooks = [];
  function observe(object, method, api, isLocal) {
    const original = object[method];
    object[method] = new Proxy(original, {
      apply(target, receiver, args) {
        let local = false;
        try { local = isLocal(args); } catch { /* an unknown destination is not loopback */ }
        // Record every call before forwarding, without URLs, path names or credentials.
        fs.appendFileSync(calls, JSON.stringify(canary ? { api, local, canary } : { api, local }) + '\n');
        return Reflect.apply(target, receiver, args);
      },
    });
    hooks.push(api);
  }
  observe(net.Socket.prototype, 'connect', 'net.Socket.prototype.connect', args => localSocket(socketOptions(args)));
  observe(tls, 'connect', 'tls.connect', localTls);
  observe(dns, 'lookup', 'dns.lookup', ([host]) => isLoopback(host));
  observe(dns.promises, 'lookup', 'dns.promises.lookup', ([host]) => isLoopback(host));
  if (typeof globalThis.fetch === 'function') {
    observe(globalThis, 'fetch', 'globalThis.fetch', ([input]) => isLoopback(new URL(input?.url ?? input).hostname));
  }
  syncBuiltinESMExports();
  selfCheck();
  const { TMP, TEMP, TMPDIR, PI_OFFLINE, PI_TELEMETRY } = process.env;
  fs.writeFileSync(join(dir, 'installed.json'), JSON.stringify({
    pid: process.pid, start: startTime(), hooks, names: Object.keys(process.env),
    TMP, TEMP, TMPDIR, PI_OFFLINE, PI_TELEMETRY,
  }));
}

module.exports = { install };
