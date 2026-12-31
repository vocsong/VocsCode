/**
 * One made-up wiki, read and searched through the desktop gateway and through the standalone MCP
 * script. The script can't import the app's rule, so the fixture pins its copy.
 */
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callIntelligenceTool, type GatewaySession, type ToolResult } from '../src/main/intelligence/gateway';
import { KnowledgeService } from '../src/main/knowledge/service';
import { defaultSettings } from '../src/main/settings';
import pages from './fixtures/knowledge-authority.json';

type Call = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
type Page = { id: string; status: string; authority: string };

let dir: string;
let desktop: Call;
let standalone: Call;
let stop: () => Promise<void> = async () => undefined;

const file = (id: string) => path.join(dir, '.vocs-code', 'wiki', ...`${id}.md`.split('/'));
const contents = async () => Promise.all(pages.map(({ id }) => fs.readFile(file(id), 'utf8')));
const parsed = (result: ToolResult): unknown => {
  expect(result.isError, result.content[0]?.text).toBeFalsy();
  return JSON.parse(result.content[0]?.text ?? '');
};

beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-authority-'));
  await fs.mkdir(path.dirname(file('auth/x')), { recursive: true });
  for (const { id, fields } of pages) await fs.writeFile(file(id), ['---', `id: ${id}`, `title: Quokka ${id.slice(5)}`, 'kind: concept', 'scope: repo', ...fields, '---', '', 'Body.', ''].join('\n'));

  const knowledge = new KnowledgeService({ log: () => undefined, settings: defaultSettings });
  const unused = async (): Promise<never> => { throw new Error('Only the wiki is under test.'); };
  const intelligence = { search: unused, trace: unused, compile: unused, historySearch: unused, recall: unused, record: unused, requestPromotion: unused, forget: unused };
  const session: GatewaySession = { sessionId: 's1', projectRoot: dir, cwd: dir, actions: ['read'] };
  desktop = (name, args) => callIntelligenceTool({ intelligence, knowledge }, session, name, args);

  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^VOCS_MEMORY_/i.test(key)));
  const child = spawn(process.execPath, [path.resolve('resources/mcp/vocs-memory.mjs')], {
    env: { ...env, VOCS_MEMORY_ROOT: path.join(dir, '.vocs-code', 'wiki'), VOCS_MEMORY_PROJECT_ROOT: dir }, stdio: ['pipe', 'pipe', 'inherit']
  });
  const closed = new Promise<void>((resolve) => { child.once('close', () => resolve()); });
  stop = async () => { child.kill(); await closed; };
  const waiting = new Map<number, (result: ToolResult) => void>();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const { id, result } = JSON.parse(line) as { id: number; result: ToolResult };
    waiting.get(id)?.(result);
  });
  let id = 0;
  standalone = (name, args) => new Promise((resolve) => {
    waiting.set(++id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } })}\n`);
  });
});
afterAll(async () => {
  await stop();
  await fs.rm(dir, { recursive: true, force: true });
});

describe.each([['the desktop gateway', () => desktop], ['the standalone server', () => standalone]] as const)('authority labels from %s', (_side, side) => {
  const expected = Object.fromEntries(pages.map(({ id, authority }) => [id, authority]));

  it('match the fixture when a page is read, and leave every page as it was', async () => {
    const before = await contents();
    const read = await Promise.all(pages.map(async ({ id }) => parsed(await side()('knowledge_read', { page: id })) as Page));
    expect(Object.fromEntries(read.map((page) => [page.id, page.authority]))).toEqual(expected);
    expect(await contents()).toEqual(before);
  });

  it('match the fixture when pages are searched', async () => {
    const { results } = parsed(await side()('knowledge_search', { query: 'quokka', limit: 40, include_historical: true })) as { results: Page[] };
    expect(Object.fromEntries(results.map((page) => [page.id, page.authority]))).toEqual(expected);
  });

  it('do not decide what a search serves: only current and uncertain pages come back by default', async () => {
    const { results } = parsed(await side()('knowledge_search', { query: 'quokka', limit: 40 })) as { results: Page[] };
    const served = pages.filter(({ fields }) => fields.some((field) => field === 'status: current' || field === 'status: uncertain')).map(({ id }) => id);
    expect(results.map(({ id }) => id).sort()).toEqual(served.sort());
  });
});
