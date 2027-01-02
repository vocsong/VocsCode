// Test process only. Route the fixed production origins to isolated loopback services before
// loading the unmodified Electron entry. Never open a real browser or contact a remote host.
import { app, safeStorage, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
const fixture = process.env.COMPUTE_FIXTURE;
const relay = process.env.COMPUTE_LOCAL_RELAY;
const seed = process.env.COMPUTE_SEED;
for (const value of [fixture, relay]) if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(value)) throw Error('Expected loopback');
delete process.env.COMPUTE_SEED;
const local = globalThis.fetch;
const dir = process.argv.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
const outage = path.join(dir, 'fixture-outage');
if (fs.existsSync(outage)) globalThis.offlineComputePort = Number(fs.readFileSync(outage, 'utf8'));
const response = await local(`${fixture}/seed`, { headers: { authorization: seed } });
if (response.ok) {
  const enrollment = await response.text();
  app.once('ready', () => {
    const file = path.join(dir, 'secrets.json');
    fs.writeFileSync(file, JSON.stringify({ 'remote-host': 'enc:' + safeStorage.encryptString(enrollment).toString('base64') }), { flag: 'wx' });
  });
}
globalThis.fetch = (input, options) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return local(input, options);
  if (url.origin === 'https://auth.vocs.io') return local(fixture + url.pathname, options);
  if (url.origin === 'https://code.vocs.io') return local(relay + url.pathname + url.search, options);
  throw Error('Non-fixture request');
};
shell.openExternal = async url => {
  if (new URL(url).origin !== 'https://auth.vocs.io') throw Error('Not a Login request');
  if (!(await local(`${fixture}/consent`, { method: 'POST', body: url })).ok) throw Error('Consent failed');
};
https.request = options => {
  if (options.host !== 'code.vocs.io' && options.hostname !== 'code.vocs.io') throw Error('Non-fixture socket');
  const destination = new URL(options.path.startsWith('/v1/compute/') ? fixture : relay);
  return http.request(Object.assign({}, options, { protocol: 'http:', host: destination.hostname, hostname: destination.hostname,
    port: destination.port, agent: false, createConnection: undefined, socketPath: undefined }));
};
// Simulate a route outage on this profile only, without modifying the app's saved target.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (globalThis.offlineComputePort && opts?.port === globalThis.offlineComputePort) {
    queueMicrotask(() => this.destroy(Object.assign(Error('Fixture direct route offline'), { code: 'EHOSTUNREACH' })));
    return this;
  }
  return connect.apply(this, args);
};
await import('../../out/main/index.js');
