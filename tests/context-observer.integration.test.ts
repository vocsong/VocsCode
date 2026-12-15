/**
 * CTX-01 with the real pinned Pi SDK: the read-only context observer must not change what reaches
 * the provider. A loopback OpenAI-compatible server records every request body on the wire, as raw
 * bytes; the same multi-step tool loop runs with the observer off, on, and deliberately failing,
 * and the bodies must match byte for byte.
 * Opt-in like the other real-SDK suites: set VOCS_CODE_PI_SDK_PACKAGE_DIR.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { CONTEXT_TRACE_MARKER, parseContextTrace, type ContextInferenceTrace } from '../resources/pi/context-trace';
import type { PiSdkRequest } from '../src/main/pi/sdk-runtime';
import { LineSplitter } from '../src/main/util/async';

const packageDir = process.env.VOCS_CODE_PI_SDK_PACKAGE_DIR;
const resources = path.resolve('resources');
const worker = path.join(resources, 'pi', 'sdk-worker.mjs');
const SECRET = 'sk-ctx-observer-sentinel-9f8e7d';
const KEY = 'ctx-observer-fixture-key';
const PROVIDER = 'ctx-loopback';
const MODEL = 'ctx-model';
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

type Frame = Record<string, any>;

async function provider() {
  const bodies: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401).end(); return; }
    const raw = Buffer.concat(chunks).toString('utf8');
    bodies.push(raw);
    const body = JSON.parse(raw);
    const last = body.messages.at(-1);
    const chunk = (delta: object, finish: string | null = null) => res.write(`data: ${JSON.stringify({
      id: 'fixture', object: 'chat.completion.chunk', model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }],
      ...(finish ? { usage: { prompt_tokens: 400 + bodies.length, completion_tokens: 5, total_tokens: 405 + bodies.length } } : {}),
    })}\n\n`);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (last.role === 'user') {
      // Turn 1 of the loop: ask for a write; the tool result comes back as turn 2.
      chunk({ tool_calls: [{ index: 0, id: 'call_write', type: 'function', function: {
        name: 'write', arguments: JSON.stringify({ path: 'out.txt', content: `written ${SECRET}` }) } }] });
      chunk({}, 'tool_calls');
    } else {
      chunk({ content: 'done' });
      chunk({}, 'stop');
    }
    res.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback address');
  return { url: `http://127.0.0.1:${address.port}/v1`, bodies };
}

async function fixture(url: string) {
  const parent = path.resolve('.vocs-code');
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(await realpath(parent), 'ctx-observer-'));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = path.join(root, 'project');
  const home = path.join(root, 'home');
  const profile = path.join(root, 'profile');
  await Promise.all([cwd, home, profile].map((dir) => mkdir(dir)));
  await writeFile(path.join(profile, 'models.json'), JSON.stringify({ providers: { [PROVIDER]: {
    baseUrl: url, api: 'openai-completions', models: [{ id: MODEL, name: 'Context fixture', input: ['text'], contextWindow: 65_536 }],
  } } }));
  await writeFile(path.join(profile, 'auth.json'), JSON.stringify({ [PROVIDER]: { type: 'api_key', key: KEY } }));
  await writeFile(path.join(profile, 'settings.json'), JSON.stringify({ retry: { enabled: false } }));
  const appended = path.join(root, 'append-system-prompt.txt');
  await writeFile(appended, `App instructions with ${SECRET}.`);
  return {
    root, cwd, appended, sessionDir: path.join(root, 'sessions'),
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, TMPDIR: root, TMP: root, TEMP: root,
      PI_CODING_AGENT_DIR: profile, PI_OFFLINE: '1', PI_TELEMETRY: '0', VOCS_CODE_PI_NONCE: 'ctx-observer-nonce',
      VOCS_CODE_PERMISSION_MODE: 'ask', VOCS_CODE_FAST_MODE: '0', CTX_FIXTURE_SECRET: SECRET,
    } as NodeJS.ProcessEnv,
  };
}

function rpc(f: Awaited<ReturnType<typeof fixture>>, request: PiSdkRequest, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [worker, packageDir!, JSON.stringify(request)], { cwd: f.cwd, env: { ...f.env, ...env }, stdio: 'pipe', windowsHide: true });
  const frames: Frame[] = [];
  const raw: string[] = [];
  let stderr = '';
  let closed = false;
  const done = new Promise<number | null>((resolve) => child.once('close', (code) => { closed = true; resolve(code); }));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const splitter = new LineSplitter((line) => { raw.push(line); try { frames.push(JSON.parse(line)); } catch { /* counted below */ } });
  child.stdout.on('data', (chunk: Buffer) => splitter.push(chunk));
  cleanups.push(async () => { if (!closed) { child.stdin.end(); setTimeout(() => child.kill('SIGKILL'), 2_000).unref(); await done; } });
  let id = 0;
  const wait = async (match: (frame: Frame) => boolean, from = 0) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const found = frames.slice(from).find(match);
      if (found) return found;
      if (closed) throw new Error(`Pi exited: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`timed out: ${stderr}`);
  };
  const send = (frame: Frame) => child.stdin.write(JSON.stringify(frame) + '\n');
  const request_ = async (type: string, fields: Frame = {}) => {
    const rid = `r${++id}`;
    send({ id: rid, type, ...fields });
    const response = await wait((frame) => frame.type === 'response' && frame.id === rid);
    expect(response.success, response.error).toBe(true);
    return response.data;
  };
  const close = async () => { child.stdin.end(); return done; };
  return { frames, raw, wait, send, request: request_, close, stderr: () => stderr };
}

/** One session: a prompt that makes the model call `write`, an approval, then the follow-up answer. */
async function toolLoop(observer: 'off' | 'on' | 'failing' | 'broken') {
  const server = await provider();
  const f = await fixture(server.url);
  // An observer that throws while Pi imports it: the worker must drop it and start anyway.
  const broken = path.join(f.root, 'broken', 'vocs-code-context.ts');
  if (observer === 'broken') {
    await mkdir(path.dirname(broken), { recursive: true });
    await writeFile(broken, "throw new Error('deliberate import failure');\nexport default () => {};\n");
  }
  // Fast mode and the effort handler rewrite the payload, so they load first, as in the app. The
  // subagents extension is left out: its agent and tool order varies between two sessions even with
  // no observer, which would hide or fake a difference. It does not rewrite payloads.
  const extensions = [...['tools', 'fast-mode', ...(observer === 'on' ? ['context'] : [])]
    .map((name) => path.join(resources, 'pi', `vocs-code-${name}.ts`)),
  ...(observer === 'failing' ? [path.resolve('tests', 'fixtures', 'context-observer-failing.ts')] : []),
  ...(observer === 'broken' ? [broken] : [])];
  const witness = path.join(f.root, 'failing-observer-witness.txt');
  const session = rpc(f, { mode: 'session', sessionDir: f.sessionDir, model: { provider: PROVIDER, model: MODEL },
    extensionPaths: extensions, appendSystemPromptFiles: [f.appended] }, {
    VOCS_CODE_CONTEXT_TRACE: observer === 'off' ? 'off' : 'metadata', CTX_FAILING_OBSERVER_WITNESS: witness });
  await session.request('get_state');
  const from = session.frames.length;
  await session.request('prompt', { message: `Write the file please. ${SECRET}` });
  const dialog = await session.wait((frame) => frame.type === 'extension_ui_request' && frame.method === 'select' && frame.title?.startsWith('VCODE_APPROVAL::'), from);
  session.send({ type: 'extension_ui_response', id: dialog.id, value: 'Allow once' });
  await session.wait((frame) => frame.type === 'agent_settled', from);
  const written = existsSync(path.join(f.cwd, 'out.txt')) ? await readFile(path.join(f.cwd, 'out.txt'), 'utf8') : null;
  const errors = session.frames.filter((frame) => frame.type === 'extension_error');
  const notices = session.frames.filter((frame) => frame.type === 'extension_ui_request' && frame.method === 'notify').map((frame) => String(frame.message));
  expect(await session.close()).toBe(0);
  const failures = existsSync(witness) ? (await readFile(witness, 'utf8')).split('\n').filter(Boolean) : [];
  return { bodies: server.bodies, written, errors, notices, raw: session.raw, root: f.root, failures, stderr: session.stderr() };
}

/** Only the fixture's own temp folder differs between sessions; everything else compares byte for byte. */
const normalize = (bodies: string[], root: string) => bodies.map((raw) => [root.replaceAll('\\', '\\\\'), root.replaceAll('\\', '/')]
  .reduce((text, spelling) => text.split(spelling).join('<root>'), raw));

test.runIf(Boolean(packageDir))('sends the same provider requests through a tool loop with the observer off and on, and traces each inference', async () => {
  const off = await toolLoop('off');
  const on = await toolLoop('on');
  const failing = await toolLoop('failing');
  const broken = await toolLoop('broken');

  // The loop really ran: two model calls, an approved write, no extension errors.
  expect(off.bodies).toHaveLength(2);
  expect(off.written).toBe(`written ${SECRET}`);
  expect(on.written).toBe(off.written);
  expect(failing.written).toBe(off.written);
  expect(broken.written).toBe(off.written);
  for (const run of [off, on, failing, broken]) expect(run.errors).toEqual([]);
  // CTX-01: byte-for-byte the same request bodies, apart from the fixture's own temp folder.
  expect(normalize(on.bodies, on.root)).toEqual(normalize(off.bodies, off.root));
  expect(normalize(failing.bodies, failing.root)).toEqual(normalize(off.bodies, off.root));
  expect(normalize(broken.bodies, broken.root)).toEqual(normalize(off.bodies, off.root));
  // The failing observer really ran inside Pi and failed both ways, yet emitted nothing and broke nothing.
  expect(failing.failures).toEqual(expect.arrayContaining(['handler', 'emit']));
  expect(on.failures).toEqual([]);
  expect(failing.notices.filter((message) => message.startsWith(CONTEXT_TRACE_MARKER))).toEqual([]);

  const markers = on.notices.filter((message) => message.startsWith(CONTEXT_TRACE_MARKER));
  expect(off.notices.filter((message) => message.startsWith(CONTEXT_TRACE_MARKER))).toEqual([]);
  const records = markers.map((message) => {
    const payload = JSON.parse(message.slice(CONTEXT_TRACE_MARKER.length));
    expect(payload).toMatchObject({ version: 1, nonce: 'ctx-observer-nonce' });
    return parseContextTrace(payload.record) as ContextInferenceTrace;
  });
  // One record per model call, none doubled, each matching its request.
  expect(records).toHaveLength(on.bodies.length);
  expect(records.map((record) => [record.kind, record.sequence, record.status])).toEqual([['inference', 1, 'completed'], ['inference', 2, 'completed']]);
  // Per call, not cumulative: the provider reported 401 prompt tokens for the first request and 402 for the second.
  expect(records.map((record) => record.inputTokens)).toEqual([401, 402]);
  for (const record of records) {
    expect(record).toMatchObject({ observationLevel: 'logical', coverage: 'partial', payloadHookCalls: 1, observerErrors: 0,
      outputTokens: 5, warnings: [] });
    expect(record.categories.map((entry) => entry.category)).toEqual(expect.arrayContaining(['harness-system', 'application-instructions', 'tool-schemas', 'user-messages']));
  }
  expect(records[1]!.categories.map((entry) => entry.category)).toEqual(expect.arrayContaining(['assistant-messages', 'tool-results']));
  // Secret sentinels were in the prompt, the appended instructions, the tool arguments and result, and the environment.
  expect(JSON.stringify(on.bodies)).toContain(SECRET);
  // Nor the API key, the provider and model names, or the fixture's folder in any spelling.
  const leaks = [SECRET, KEY, PROVIDER, MODEL, on.root, JSON.stringify(on.root).slice(1, -1), on.root.replaceAll('\\', '/')];
  for (const message of markers) for (const leak of leaks) expect(message).not.toContain(leak);
  // Tracing adds no notice to the RPC stream other than its own trace markers.
  const offNotices = new Set(off.notices.map((message) => message.replaceAll(off.root, '<root>')));
  expect(on.notices.filter((message) => !message.startsWith(CONTEXT_TRACE_MARKER) && !offNotices.has(message.replaceAll(on.root, '<root>')))).toEqual([]);
  // Tracing adds nothing to the worker's diagnostics that the untraced run did not already have.
  const added = on.stderr.split('\n').filter((line) => line && !off.stderr.includes(line));
  for (const line of added) for (const leak of [SECRET, KEY]) expect(line).not.toContain(leak);
}, 60_000);
