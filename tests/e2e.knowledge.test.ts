/**
 * End-to-end flow for Layer 2 project knowledge: a wiki seeded on disk is ingested and rendered in
 * the right panel's Knowledge tab without any accept step, labels and provenance are shown, a claim
 * is rejected (tombstoned) from its row, and an open page's anchors and relation graph render.
 * Graphify indexes a real Git checkout locally; an offline Pi RPC fixture exercises
 * passive recall, local usage accounting, and authenticated MCP draft review. Requires `npm run build`;
 * gated by VOCS_CODE_E2E_UI=1.
 */
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, promises as fs } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright-core';
import { KNOWLEDGE_PUBLISH_DIR, serializeKnowledgeDocument, type KnowledgePageMeta } from '../src/shared/knowledge';
import type { KnowledgeUsageReport, KnowledgeUsageTotals } from '../src/shared/knowledge-usage';
import { MCP_BUILTIN_IDS, type SessionMeta, type TranscriptItem } from '../src/shared/types';
import { isolatedEnv, openNewSession, seedSettings } from './e2e-ui';
import { offlinePi } from './support/offline-pi';

const enabled = process.env.VOCS_CODE_E2E_UI === '1';
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
let app: ElectronApplication | null = null;

afterAll(async () => {
  await app?.close().catch(() => undefined);
});

/** Launches the built app against a throwaway userData directory and returns its window. */
async function launchApp(userData: string): Promise<Page> {
  const packaged = process.env.HARNESS_E2E_EXE;
  app = await electron.launch({
    executablePath: packaged || (require('electron') as string),
    args: packaged ? [`--user-data-dir=${userData}`] : [path.join(root, 'out', 'main', 'index.js')],
    env: isolatedEnv(userData, { PI_CODING_AGENT_DIR: path.join(userData, 'pi') }),
    timeout: 60_000
  });
  const win: Page = await app.firstWindow();
  await win.waitForSelector('.brand', { timeout: 60_000 });
  return win;
}

/** An idle native session so the panel opens without a harness or a provider key. */
function sessionFor(project: string, id: string, title = 'Knowledge panel'): SessionMeta {
  return {
    id,
    title,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    config: { harness: 'native', projectRoot: project, permissionMode: 'ask' },
    cwd: project,
    status: 'idle',
    harnessRef: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 },
    queued: 0
  } as SessionMeta;
}

async function seedSessions(userData: string, ...sessions: SessionMeta[]): Promise<void> {
  await fs.writeFile(path.join(userData, 'sessions.json'), JSON.stringify(sessions));
  await Promise.all(sessions.map(async ({ id }) => {
    const dir = path.join(userData, 'sessions', id);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'transcript.jsonl'), '');
  }));
}

/** Selects a session and opens the same Knowledge entry in either interface mode. */
async function openKnowledge(win: Page, title?: string): Promise<void> {
  const rows = win.getByTestId('session-row');
  const row = title ? rows.filter({ hasText: title }) : rows.first();
  // Zen restores the selected session with its sidebar collapsed to a rail. Do not click behind it.
  if (!(await row.evaluate((el) => el.classList.contains('active')))) await row.click();
  const knowledge = win.getByTestId('knowledge-tab');
  if (!(await knowledge.isVisible())) await win.getByTestId('panel-bottom-knowledge').click();
  await knowledge.waitFor({ timeout: 30_000 });
}

function pageMeta(over: Partial<KnowledgePageMeta>): KnowledgePageMeta {
  return {
    id: 'conventions/harness-lifecycle',
    title: 'Harness lifecycle',
    kind: 'convention',
    status: 'current',
    scope: 'repo',
    claim: 'A harness process belongs to exactly one session.',
    keywords: ['harness', 'session'],
    labels: ['session-lifecycle'],
    updatedBy: 'agent:bootstrap',
    sources: [],
    anchors: [],
    related: [],
    supersedes: [],
    contradicts: [],
    ...over
  };
}

describe.runIf(enabled)('project knowledge panel', () => {
  it('renders the auto-ingested wiki, rejects a claim, and shows anchors and relations', async () => {
    const tmp = path.join(os.tmpdir(), `vocs-code-knowledge-${Date.now()}`);
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const wiki = path.join(project, '.vocs-code', 'wiki');
    await fs.mkdir(path.join(wiki, 'conventions'), { recursive: true });
    await fs.mkdir(path.join(wiki, 'gotchas'), { recursive: true });
    await fs.mkdir(userData, { recursive: true });
    // An auto-ingested page: current with no human review step, and an anchor to check.
    const lifecycleBody = 'The main process owns harness lifetime. A <b>literal</b> PTY example.';
    await fs.writeFile(
      path.join(wiki, 'conventions', 'harness-lifecycle.md'),
      serializeKnowledgeDocument(pageMeta({ anchors: [{ file: 'src/main/session-manager.ts', symbol: 'buildContext' }] }), lifecycleBody)
    );
    // A second current page that relates to the first, so the graph has an edge to render.
    await fs.writeFile(
      path.join(wiki, 'gotchas', 'duplicate-pty.md'),
      serializeKnowledgeDocument(
        pageMeta({
          id: 'gotchas/duplicate-pty',
          title: 'Duplicate PTYs',
          kind: 'gotcha',
          claim: 'Renderer reconnects can duplicate a PTY.',
          labels: ['pty-lifecycle'],
          updatedBy: 'agent:distill',
          related: ['conventions/harness-lifecycle']
        }),
        'Reconnects must stay in the main process.'
      )
    );
    // A throwaway page to reject; its claim must end up tombstoned and its file removed.
    await fs.writeFile(
      path.join(wiki, 'gotchas', 'stale-flag.md'),
      serializeKnowledgeDocument(pageMeta({ id: 'gotchas/stale-flag', title: 'Stale flag', kind: 'gotcha', claim: 'The stale flag is set by the CLI.', labels: ['cli'] }), 'A flag the CLI sets.')
    );
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));

    await seedSessions(userData, sessionFor(project, 's_knowledge_e2e'));

    const win = await launchApp(userData);
    await openKnowledge(win);

    // The page is there on first paint: ingestion is automatic, with no queue to accept from.
    const lifecycle = win.getByTestId('knowledge-page-conventions/harness-lifecycle');
    await lifecycle.waitFor({ timeout: 10_000 });
    const lifecycleText = await lifecycle.innerText();
    expect(lifecycleText).toContain('accepted');
    expect(lifecycleText).toContain('agent:bootstrap');
    expect(await win.getByTestId('knowledge-labels-conventions/harness-lifecycle').innerText()).toContain('session-lifecycle');
    expect(await win.getByTestId('knowledge-auto-note').innerText()).toContain('automatically');
    expect(await win.getByTestId('knowledge-accept-all').count()).toBe(0);
    expect(await win.getByTestId('knowledge-proposals').count()).toBe(0);

    // Rejecting a claim tombstones it and removes the page, with nothing left on disk.
    const staleFile = path.join(wiki, 'gotchas', 'stale-flag.md');
    expect(await fs.readFile(staleFile, 'utf8')).toContain('status: current');
    expect(await win.getByTestId('knowledge-rejected').count()).toBe(0);
    await win.getByTestId('knowledge-row-reject-gotchas/stale-flag').click();
    await win.getByTestId('knowledge-page-gotchas/stale-flag').waitFor({ state: 'detached', timeout: 10_000 });
    expect(await fs.readFile(staleFile, 'utf8').catch(() => '')).toBe('');
    const rejected = JSON.parse(await fs.readFile(path.join(wiki, '_rejected.json'), 'utf8')) as Record<string, { claim: string }>;
    expect(Object.values(rejected).map((r) => r.claim)).toContain('The stale flag is set by the CLI.');

    // The ledger is what keeps that accountable: the claim being kept out of every agent's reach is
    // readable, not just remembered.
    const ledger = win.getByTestId('knowledge-rejected');
    await ledger.waitFor({ timeout: 10_000 });
    expect(await ledger.innerText()).toContain('1 rejected claim');
    await ledger.locator('summary').click();
    expect(await ledger.innerText()).toContain('The stale flag is set by the CLI.');

    // "session" matches metadata; only "pty" matches this page's body.
    const search = win.getByRole('textbox', { name: 'Search project knowledge' });
    await search.fill('session pty');
    await search.press('Enter');
    const excerpt = lifecycle.locator('.knowledge-snippet');
    await excerpt.waitFor({ timeout: 10_000 });
    expect(await excerpt.locator('mark').allTextContents()).toEqual(['PTY']);
    expect(await excerpt.textContent()).toBe(lifecycleBody);
    expect(await excerpt.locator('b').count()).toBe(0);

    // An anchor is checked against GitNexus live; this sandbox has no index, so the panel says so
    // instead of failing or pretending the pointer is good.
    await lifecycle.click();
    await win.getByTestId('knowledge-detail').waitFor({ timeout: 10_000 });
    const detail = await win.getByTestId('knowledge-detail').innerText();
    // innerText reflects the rendered case (the heading is uppercased by CSS) and the flex row
    // breaks the anchor into separate lines.
    expect(detail).toContain('The main process owns harness lifetime.');
    expect(detail).toContain('GITNEXUS ANCHORS');
    expect(detail).toContain('buildContext');
    expect(detail).toContain('not checked');
    expect(detail).toContain('This project is not indexed by GitNexus.');

    // The relation graph is derived from the pages: the gotcha points at this page.
    const relations = win.getByTestId('knowledge-graph');
    await relations.waitFor({ timeout: 10_000 });
    const relationText = await relations.innerText();
    expect(relationText).toContain('related');
    expect(relationText).toContain('Duplicate PTYs');

    // The built-in MCP server for the wiki is injected and shown on the MCP tab.
    await win.getByTestId('panel-bottom-mcp').click();
    const builtin = win.getByTestId('builtin-vocs-memory');
    await builtin.waitFor({ timeout: 10_000 });
    expect(await builtin.innerText()).toContain('on');
    // The AGENTS.md snippet stays collapsed until asked for, and copies to the real clipboard.
    expect(await win.getByTestId('memory-guide-text').count()).toBe(0);
    await win.getByTestId('memory-guide-toggle').click();
    const guide = win.getByTestId('memory-guide-text');
    await guide.waitFor({ timeout: 10_000 });
    const guideText = await guide.innerText();
    expect(guideText).toContain('Memory — you have three layers');
    expect(guideText).toContain('session_history_search');
    await win.getByTestId('memory-guide-copy').click();
    await expect.poll(() => app!.evaluate(({ clipboard }) => clipboard.readText()), { timeout: 10_000 }).toContain('**L3 — session history.**');

    await app!.close();
    app = null;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('starts an empty wiki on request without passively scanning when no utility is selected', async () => {
    const tmp = path.join(os.tmpdir(), `vocs-code-knowledge-empty-${Date.now()}`);
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'project');
    const wiki = path.join(project, '.vocs-code', 'wiki');
    await fs.mkdir(userData, { recursive: true });
    // A directory with nothing to scan and no wiki: without this control the project could never
    // have one, because "generate from docs" has nothing to read.
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project));
    await seedSessions(userData, sessionFor(project, 's_knowledge_empty'));

    const win = await launchApp(userData);
    await openKnowledge(win);

    const empty = win.getByText('No project wiki yet');
    await empty.waitFor({ timeout: 10_000 });
    await expect(fs.stat(wiki)).rejects.toMatchObject({ code: 'ENOENT' });
    await win.getByTestId('knowledge-create').click();
    // The panel stops calling this project wiki-less, and the directory agents write into is there.
    await empty.waitFor({ state: 'detached', timeout: 10_000 });
    await expect.poll(async () => (await fs.stat(wiki).catch(() => null))?.isDirectory() ?? false, { timeout: 10_000 }).toBe(true);

    await app!.close();
    app = null;
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('automatically indexes committed code with bundled Graphify and keeps wiki and history available', async () => {
    // Only an unstaged dev build may take the unavailable path. A packaged build, an explicit
    // opt-in, or even a partially staged payload with the launcher must pass the real index check.
    const expectBundle = !!process.env.HARNESS_E2E_EXE || process.env.VOCS_CODE_GRAPHIFY_E2E === '1'
      || existsSync(path.join(root, 'resources', 'graphify-runtime', `${process.platform}-${process.arch}`, 'launch.py'));
    const wait = { timeout: 10_000 };
    const graphWait = { timeout: 60_000 };
    // Graphify requires a physical checkout; e.g. the macOS temp path can traverse /var.
    const tmp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'vocs-graphify-e2e-'));
    const userData = path.join(tmp, 'userData');
    const project = path.join(tmp, 'rotor-project');
    const trackedFile = 'src/rotor.py';
    const untrackedFile = 'src/regulator.py';
    const symbol = 'amberPendulumFixture';
    const dirtySymbol = 'hiddenFlywheelFixture';
    const untrackedSymbol = 'slateRegulatorFixture';
    const python = (name: string) => `def ${name}():\n    return 42\n`;
    const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    gitEnv.GIT_CONFIG_NOSYSTEM = '1';
    gitEnv.GIT_CONFIG_GLOBAL = path.join(tmp, 'gitconfig');
    const git = (...args: string[]) => execFileSync('git', args, {
      cwd: project, env: gitEnv, encoding: 'utf8', windowsHide: true, timeout: 10_000
    }).trim();
    const session = sessionFor(project, 's_graphify_e2e', 'Rotor calibration session');
    const wikiTitle = 'Rotor calibration notes';
    const transcript: TranscriptItem = { id: 'u1', kind: 'user', ts: Date.now(), text: `We checked ${symbol} on the test bench.` };
    try {
      const wiki = path.join(project, '.vocs-code', 'wiki', 'conventions');
      await Promise.all([userData, path.dirname(path.join(project, trackedFile)), wiki].map((dir) => fs.mkdir(dir, { recursive: true })));
      git('init', '--quiet', '--template=');
      git('config', 'user.name', 'Graphify E2E fixture');
      git('config', 'user.email', 'e2e@example.com');
      await fs.writeFile(path.join(project, trackedFile), python(symbol));
      git('add', '--', trackedFile);
      git('commit', '-qm', 'Add rotor fixture');
      const revision = git('rev-parse', 'HEAD');
      // The tracked file on disk no longer contains the committed symbol at all.
      await fs.writeFile(path.join(project, trackedFile), python(dirtySymbol));
      await fs.writeFile(path.join(project, untrackedFile), python(untrackedSymbol));
      await fs.writeFile(path.join(wiki, 'rotor.md'), serializeKnowledgeDocument(pageMeta({
        id: 'conventions/rotor', title: wikiTitle, claim: `Calibrate ${symbol} before measuring.`, keywords: [symbol], labels: ['calibration']
      }), 'Record the calibration before measuring the rotor.'));
      // Skip onboarding, but leave intelligence settings and the graph cache entirely unseeded.
      await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, { mcpDisabledBuiltins: ['gitnexus', 'cua-driver'] }));
      await seedSessions(userData, session);
      await fs.writeFile(path.join(userData, 'sessions', session.id, 'transcript.jsonl'), JSON.stringify(transcript) + '\n');

      const win = await launchApp(userData);
      await openKnowledge(win, session.title);
      const tab = (view: 'sources' | 'evidence') => win.getByTestId(`knowledge-view-${view}`).click(wait);
      await tab('sources');
      const status = win.getByTestId('graph-status');
      const globalSwitch = win.getByTestId('setting-graphify');
      const projectSwitch = win.getByTestId('setting-graphify-project');
      const indexButton = win.getByTestId('graph-index');
      await status.waitFor(wait);
      expect(await globalSwitch.isChecked()).toBe(true);
      expect(await projectSwitch.isChecked()).toBe(true);
      if (expectBundle) {
        await status.getByText(/^Bundled\b/).waitFor(wait);
        // No switch changes, Build index click, or Evidence search started the worker.
        await status.getByText('Indexed', { exact: true }).waitFor(graphWait);
        await win.getByTestId('sources-view').getByTitle(revision, { exact: true }).waitFor(wait);
      } else {
        await status.getByText('Unavailable', { exact: true }).waitFor(wait);
        await status.getByText('Not indexed', { exact: true }).waitFor(wait);
        expect(await indexButton.isDisabled()).toBe(true);
      }

      await tab('evidence');
      const evidence = win.getByTestId('evidence-view');
      const search = async (query: string) => {
        const input = evidence.getByTestId('evidence-query');
        await input.clear(wait); // Reset the previous response, even when reissuing the same query.
        await input.fill(query, wait);
        await evidence.getByTestId('evidence-search').click(wait);
        await evidence.getByText(/^Detected intent:/).waitFor(wait);
      };
      const rowsFrom = (provider: 'graph' | 'wiki' | 'history') => evidence.getByTestId('evidence-row')
        .filter({ has: win.getByText(provider, { exact: true }) });
      const graphRows = rowsFrom('graph');
      const graphSymbol = (name: string) => graphRows.filter({
        has: win.getByRole('heading', { name: new RegExp(`^${name}(?:\\(\\))?$`) })
      });
      const wikiResult = rowsFrom('wiki').filter({ hasText: wikiTitle });
      const historyResult = rowsFrom('history').filter({ hasText: transcript.text });
      // The real transcript index backfills asynchronously on a cold profile, especially in the
      // unavailable branch where there is no wait for the graph to finish first.
      await expect.poll(async () => {
        await search(symbol);
        return historyResult.count();
      }, wait).toBe(1);
      expect(await wikiResult.count()).toBe(1);
      if (!expectBundle) {
        expect(await graphRows.count()).toBe(0);
        expect(await evidence.getByTestId('evidence-missing').innerText(wait)).toMatch(/Graphify[^.]*unavailable/i);
        return;
      }

      const committedResult = graphSymbol(symbol);
      await committedResult.getByTitle(revision, { exact: true }).waitFor(wait);
      // Demand a relative citation, not merely a suffix on an absolute snapshot path.
      expect(await committedResult.innerText(wait)).toMatch(/(?:^|\s)src\/rotor\.py(?=[:\s]|$)/);
      for (const uncommitted of [dirtySymbol, untrackedSymbol]) {
        await search(uncommitted);
        expect(await graphRows.count(), `${uncommitted} must not be indexed`).toBe(0);
      }

      // Commit only the untracked file while the same session stays selected. Evidence is read-only;
      // the desktop's background refresh must publish the next HEAD for this symbol to appear.
      git('add', '--', untrackedFile);
      git('commit', '-qm', 'Add regulator fixture');
      const nextRevision = git('rev-parse', 'HEAD');
      await expect.poll(async () => {
        await search(untrackedSymbol);
        return graphSymbol(untrackedSymbol).getByTitle(nextRevision, { exact: true }).count();
      }, { ...graphWait, interval: 2_000 }).toBe(1);
      await search(symbol);
      await committedResult.getByTitle(nextRevision, { exact: true }).waitFor(wait);

      await tab('sources');
      await projectSwitch.click(wait);
      await expect.poll(() => projectSwitch.isChecked(), wait).toBe(false);
      expect(await indexButton.isDisabled()).toBe(true);
      expect(await globalSwitch.isChecked()).toBe(true);
      await tab('evidence');
      await search(symbol);
      expect(await graphRows.count()).toBe(0);
      expect(await wikiResult.count()).toBe(1);
      expect(await historyResult.count()).toBe(1);
    } finally {
      await app?.close().catch(() => undefined);
      app = null;
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 180_000);

  it('recalls a cited local lesson on demand, tracks opt-in usage through restart, and keeps an agent draft pending review', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-local-reflection-e2e-'));
    const userData = path.join(tmp, 'userData');
    const usageFile = path.join(userData, 'intelligence', 'knowledge-usage.json');
    const project = path.join(tmp, 'retry-project');
    const otherProject = path.join(tmp, 'untracked-project');
    const otherSession = sessionFor(otherProject, 's_knowledge_untracked', 'Untracked session');
    const title = 'Retry investigation';
    const freshTitle = 'Fresh lease session';
    const model = 'fixture-chat';
    const recallQuery = 'quasar retry fence';
    const wikiQuery = 'heliostamp'; // A wiki-only match, independent of asynchronous transcript indexing.
    const emptyQuery = 'amethystflywheel';
    const lesson = 'Retain the quasar retry fence until its persisted acknowledgment has been read.';
    const detail = 'The second worker tried to replay a completed write while the acknowledgment was still being read.';
    const currentTitle = 'Job journal format'; // Positive control for startup priming.
    const sourceRef = 'src/lease.ts';
    const draft = {
      title: 'Lease shutdown ordering',
      claim: 'Cancel the topaz renewal timer before relinquishing its lease.',
      body: 'A pending renewal can touch a released lease. Keep cancellation before release in stopLease when changing lease shutdown.',
      sources: [{ type: 'file', ref: sourceRef }],
      memory_type: 'procedural',
      draft: true
    };
    const turns = [
      { prompt: 'Explain the replay observed in the delayed-acknowledgment test.', reply: `${detail}\n\nLesson learned: ${lesson}` },
      { prompt: `Recall the ${recallQuery} lesson, then explain the delayed lease renewal and draft its shutdown rule.`, reply: `The renewal timer fired after the worker had already released the lease.\n\nLesson learned: ${draft.claim}` }
    ] as const;
    const tool = (id: string, name: string, args: Record<string, unknown>) => ({
      id, type: 'function', function: { name: `mcp__vocs_memory__${name}`, arguments: JSON.stringify(args) }
    });
    const recordDraft = tool('call_draft', 'knowledge_record', draft);
    const calls = [
      tool('call_recall_unqueried', 'memory_recall', {}),
      tool('call_recall_topical', 'memory_recall', { query: recallQuery }),
      // Rationale ranks the learned note ahead of an identical transcript excerpt, regardless of index flush timing.
      tool('call_compile', 'context_compile', { query: `Why ${recallQuery}?` }),
      recordDraft
    ];
    const requests: string[] = [];
    const continuation = 'MCP tool results';
    // The loopback provider only scripts model output. The Pi MCP extension executes the tools through the
    // app's real session-scoped stdio server and authenticated gateway.
    const server = createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
        requests.push(`${req.method} ${req.url}`);
        res.writeHead(404).end();
        return;
      }
      let json = '';
      req.setEncoding('utf8').on('data', (chunk: string) => { json += chunk; });
      req.on('end', () => {
        try {
          const body = JSON.parse(json) as {
            model: string; stream?: boolean;
            messages: { role: string; content: string; tool_call_id?: string }[];
            tools?: { function: { name: string } }[];
          };
          if (body.model === model && body.stream === true) {
            const message = body.messages.at(-1);
            const turn = turns.find(({ prompt }) => message?.role === 'user' && message.content === prompt);
            const results = body.messages.slice(-calls.length);
            const continuing = results.length === calls.length && results.every((item, i) => item.role === 'tool' && item.tool_call_id === calls[i]!.id);
            const chunk = (delta: object, finish_reason: 'stop' | 'tool_calls' | null) =>
              `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
            const stream = (delta: object, finish: 'stop' | 'tool_calls') => {
              res.writeHead(200, { 'content-type': 'text/event-stream' });
              res.end(chunk({ role: 'assistant', ...delta }, null) + chunk({}, finish) + 'data: [DONE]\n\n');
            };
            if (turn === turns[1]) {
              const missing = calls.filter((call) => !body.tools?.some(({ function: fn }) => fn.name === call.function.name));
              if (missing.length) {
                requests.push(`Missing MCP tools: ${missing.map((call) => call.function.name).join(', ')}`);
                res.writeHead(400).end(requests.at(-1));
                return;
              }
              requests.push(turn.prompt);
              stream({ tool_calls: calls.map((call, index) => ({ index, ...call })) }, 'tool_calls');
              return;
            }
            if (turn === turns[0] || continuing) {
              requests.push(continuing ? continuation : turns[0].prompt);
              stream({ content: continuing ? turns[1].reply : turns[0].reply }, 'stop');
              return;
            }
          }
          requests.push(`Unexpected completion: ${body.model} (stream=${body.stream})`);
        } catch {
          requests.push('Malformed completion');
        }
        res.writeHead(400).end();
      });
    });
    const wait = { timeout: 15_000 };
    try {
      const listening = once(server, 'listening');
      server.listen(0, '127.0.0.1');
      await listening;
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Reflection fixture did not bind a TCP address');
      const wiki = path.join(project, '.vocs-code', 'wiki', 'conventions');
      const source = path.join(project, sourceRef);
      await Promise.all([userData, wiki, path.dirname(source), otherProject].map((dir) => fs.mkdir(dir, { recursive: true })));
      await seedSessions(userData, otherSession);
      await fs.writeFile(source, 'export function stopLease(cancelRenewal: () => void, release: () => void) {\n  cancelRenewal();\n  release();\n}\n');
      await fs.writeFile(path.join(wiki, 'job-journal.md'), serializeKnowledgeDocument(pageMeta({
        id: 'conventions/job-journal', title: currentTitle, claim: 'The job journal is append-only.', keywords: [wikiQuery]
      }), 'Append a new entry instead of rewriting old entries.'));
      // Leave intelligence, knowledge and the utility model unset. Override the built-in keyless
      // provider too, so even a mistaken background fallback reaches only the loopback server.
      await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(project, {
        folders: [project, otherProject], folderOrder: [project, otherProject],
        defaultHarness: 'pi', defaultPermissionMode: 'ask', defaultModelByHarness: { pi: { provider: 'ollama', model } },
        binaries: await offlinePi(userData, [{ id: model, provider: 'ollama', displayName: 'Fixture chat' }], address.port),
        providers: [{ id: 'ollama', kind: 'ollama', enabled: true, baseUrl: `http://127.0.0.1:${address.port}/v1`,
          models: [{ id: model, provider: 'ollama', displayName: 'Fixture chat' }] }],
        agent: { enabled: false }, mcpDisabledBuiltins: MCP_BUILTIN_IDS.filter((id) => id !== 'vocs-memory'), notifications: false
      }));

      let win = await launchApp(userData);
      const startNamedSession = async (name: string) => {
        await openNewSession(win);
        // Name the session before the first send so opening-prompt naming cannot make a request.
        await win.getByRole('button', { name: 'Advanced', exact: true }).click(wait);
        await win.getByPlaceholder('Auto from first prompt').fill(name, wait);
        await win.getByRole('button', { name: /^Start session/ }).click(wait);
        const id = await win.getByTestId('session-row').filter({ hasText: name }).getAttribute('data-session-id', wait);
        if (!id) throw new Error('New session has no session id');
        return id;
      };
      const sessionId = await startNamedSession(title);
      const tab = async (view: 'knowledge' | 'sources' | 'memory' | 'evidence') => { await win.getByTestId(`knowledge-view-${view}`).click(wait); };
      const reflection = () => win.getByTestId('setting-reflection');
      const readView = () => win.evaluate((id) => window.harness.invoke('intelligence:view', { sessionId: id }), sessionId);
      // Read the exact counters and ephemeral receipt from the real owner IPC, not renderer state.
      const readUsage = (id = sessionId) => win.evaluate((id) => window.harness.invoke('intelligence:usage:view', { sessionId: id, days: 7 }), id);
      const emptyTotals: KnowledgeUsageTotals = {
        hit: 0, empty: 0, failed: 0, helped: 0, notHelpful: 0, staleGraph: 0, truncated: 0,
        sources: {}, p50: null, p95: null, meanResponseBytes: null
      };
      const offUsage: KnowledgeUsageReport = { enabled: false, days: 7, desktop: emptyTotals, agent: emptyTotals };
      const usage = () => win.getByRole('tabpanel', { name: 'Usage', exact: true });
      const tracking = () => usage().getByRole('checkbox', { name: 'Track usage for this project', exact: true });
      const openUsage = async () => {
        await win.getByRole('tab', { name: 'Usage', exact: true }).click(wait);
        await tracking().waitFor(wait);
      };
      const evidence = () => win.getByTestId('evidence-view');
      const evidenceRows = () => evidence().getByTestId('evidence-row');
      const searchFeedback = () => evidence().getByRole('group', { name: 'Did this search help?', exact: true });
      const searchEvidence = async (query: string) => {
        const input = evidence().getByTestId('evidence-query');
        await input.clear(wait); // Reset the previous response, including when polling the same query.
        await input.fill(query, wait);
        await evidence().getByTestId('evidence-search').click(wait);
        await evidence().getByText(/^Detected intent:/).waitFor(wait);
      };
      const searchWiki = async () => {
        await searchEvidence(wikiQuery);
        await evidenceRows().getByRole('heading', { name: currentTitle, exact: true }).waitFor(wait);
        expect(await evidenceRows().count()).toBe(1);
        expect(await evidenceRows().getByText('wiki', { exact: true }).count()).toBe(1);
      };
      const sendTurn = async (index: 0 | 1) => {
        // The idle Composer sends as the user with mode 'now', not a queued or Plan turn.
        await win.getByPlaceholder(/^(Message the agent|Ask anything)/).fill(turns[index].prompt, wait);
        await win.getByRole('button', { name: 'Send', exact: true }).click(wait);
        if (index === 1) {
          const approval = win.locator('.approval.pending').filter({
            has: win.getByText(`pi wants to use ${recordDraft.function.name}`, { exact: true })
          });
          await approval.waitFor(wait);
          // Pi ran the lookups while Local was on. Disable capture before the final reply,
          // without adding a chat turn. Permission to file the draft does not review the claim.
          await reflection().selectOption('off', wait);
          await expect.poll(async () => (await readView()).settings.reflection, wait).toBe('off');
          await approval.getByRole('button', { name: 'Allow once', exact: true }).click(wait);
        }
        await expect.poll(() => win.evaluate(async (id) => {
          const meta = await window.harness.invoke('sessions:get', { id });
          const items = await window.harness.invoke('sessions:transcript', { id });
          return {
            status: meta?.status, permission: meta?.config.permissionMode, queued: meta?.queued,
            users: items.flatMap((item) => item.kind === 'user' ? [{ text: item.text, mode: item.queuedAs, owner: item.userInput?.sessionId }] : []),
            replies: items.flatMap((item) => item.kind === 'assistant' && !item.streaming ? [item.text] : []),
            turns: items.flatMap((item) => item.kind === 'turn' ? [item.status] : [])
          };
        }, sessionId), wait).toEqual({
          status: 'idle', permission: 'ask', queued: 0,
          users: turns.slice(0, index + 1).map(({ prompt }) => ({ text: prompt, mode: 'now', owner: sessionId })),
          replies: turns.slice(0, index + 1).map(({ reply }) => reply),
          turns: Array(index + 1).fill('completed')
        });
      };

      await openKnowledge(win, title);
      await openUsage();
      expect(await tracking().isChecked()).toBe(false);
      await usage().getByText('No lookups recorded in this period.', { exact: true }).waitFor(wait);
      await tab('sources');
      expect(await reflection().inputValue(wait)).toBe('local');
      expect(await reflection().locator('option:checked').textContent(wait)).toMatch(/local after completed turns/i);
      await tab('memory');
      await win.getByTestId('memory-add').waitFor(wait);
      expect(await win.getByTestId('memory-row').count()).toBe(0);

      // Leave Memory open: the candidate must appear without Reflect, reload or a tab revisit.
      await sendTurn(0);
      const answerId = await win.evaluate(async (id) => {
        const items = await window.harness.invoke('sessions:transcript', { id });
        return items.findLast((item) => item.kind === 'assistant')?.id;
      }, sessionId);
      expect(answerId).toBeDefined();
      const ref = `${sessionId}#${answerId}`;
      const memoryRow = () => win.getByTestId('memory-row').filter({ hasText: lesson });
      const expectCandidate = async () => {
        const row = memoryRow();
        expect(await row.getByTestId('memory-state').innerText(wait)).toBe('candidate');
        expect(await row.getByRole('list', { name: 'Sources', exact: true }).innerText(wait)).toContain(`transcript: ${ref}`);
      };
      await expectCandidate();
      const { records, personal, shared, promotions } = await readView();
      expect(records).toEqual([expect.objectContaining({
        state: 'candidate', scope: 'project', sessionId, text: lesson,
        sources: [expect.objectContaining({ type: 'transcript', ref })]
      })]);
      expect({ personal, shared, promotions }).toEqual({ personal: [], shared: [], promotions: [] });
      const recordIds = () => readView().then((view) => view.records.map(({ id }) => id));
      const learnedId = records[0]!.id;

      await tab('evidence');
      expect(await evidence().getByTestId('evidence-scope').inputValue(wait)).toBe('project');
      await searchEvidence(recallQuery);
      const result = evidenceRows().filter({ hasText: recallQuery, has: win.getByText('memory', { exact: true }) });
      await result.getByText('candidate', { exact: true }).waitFor(wait);
      await result.getByText('history', { exact: true }).waitFor(wait);
      expect(await searchFeedback().count()).toBe(0);
      expect(await readUsage()).toEqual(offUsage);
      await expect(fs.stat(usageFile)).rejects.toMatchObject({ code: 'ENOENT' });

      await openUsage();
      await tracking().press('Space', wait);
      await expect.poll(() => tracking().isChecked(), wait).toBe(true);
      expect(await readUsage()).toEqual({ ...offUsage, enabled: true });
      await tab('evidence');
      await searchWiki();
      const helped = searchFeedback().getByRole('button', { name: 'Helped', exact: true });
      await helped.click(wait);
      await expect.poll(() => helped.getAttribute('aria-pressed', wait), wait).toBe('true');
      await searchEvidence(emptyQuery);
      await evidence().getByText(/^No evidence matched/).waitFor(wait);
      expect(await evidenceRows().count()).toBe(0);
      await searchFeedback().waitFor(wait);

      await tab('sources');
      await sendTurn(1);
      expect(await recordIds()).toEqual([learnedId]);

      const tools = await win.evaluate(async (id) => {
        const items = await window.harness.invoke('sessions:transcript', { id });
        return items.filter((item) => item.kind === 'tool');
      }, sessionId);
      expect(tools).toMatchObject(calls.map(({ id, function: fn }) => ({ id, name: fn.name, status: 'done', output: expect.any(String) })));
      const [unqueried, recalled, compiled, recorded] = tools;
      expect(JSON.parse(unqueried!.output!)).toMatchObject({ count: 0, records: [] });
      expect(JSON.parse(recalled!.output!)).toMatchObject({
        count: 1,
        records: [{
          id: learnedId, scope: 'project', state: 'candidate', servable: false, historical: true, text: lesson,
          sources: expect.arrayContaining([expect.objectContaining({ type: 'transcript', ref })])
        }]
      });
      const [beforeHistory, history] = compiled!.output!.split('\n## History\n');
      const citation = `memory:${learnedId}`;
      expect(beforeHistory).not.toContain(citation);
      expect(history).toContain('unverified recollection');
      const citedLine = history?.split('\n## ')[0]?.split('\n').find((line) => line.includes(citation));
      expect(citedLine, `Expected ${citation} in History:\n${compiled!.output}`).toContain(lesson);
      expect(citedLine).toContain(`[${citation} · ${path.basename(project)} · history`);
      expect(citedLine).toContain(`transcript:${ref}`);

      const receipt = JSON.parse(recorded!.output!) as { id: string };
      expect(receipt).toMatchObject({ stored: 'wiki', state: 'draft', id: expect.stringMatching(/^[^\s]+$/) });

      await openUsage();
      const agentVote = usage().getByRole('group', { name: 'Did this agent lookup help?', exact: true })
        .getByRole('button', { name: 'Not helpful', exact: true });
      await agentVote.click(wait);
      await expect.poll(() => agentVote.getAttribute('aria-pressed', wait), wait).toBe('true');
      const { recentAgent, ...savedUsage } = await readUsage();
      // Ordinary history can arrive before or after this turn and may be deduplicated in a packet.
      // Compare the counters to what was actually delivered, not to transcript index flush timing.
      const compiledHistory = /\[history:/.test(compiled!.output!);
      const historyCalls = Number(compiledHistory) + Number(JSON.parse(recalled!.output!).history.length > 0);
      expect(recentAgent).toMatchObject({
        lookup: 'context_compile', outcome: 'hit', sources: [...(compiledHistory ? ['history'] : []), 'passive'], receipt: expect.any(String), vote: 'not-helpful'
      });
      // Two desktop searches, three MCP reads; neither the MCP draft nor feedback is a lookup.
      expect(savedUsage).toEqual({
        ...offUsage, enabled: true,
        desktop: { ...emptyTotals, hit: 1, empty: 1, helped: 1, sources: { wiki: 1 }, p50: expect.anything() },
        agent: { ...emptyTotals, hit: 2, empty: 1, notHelpful: 1, sources: { ...(historyCalls ? { history: historyCalls } : {}), passive: 2 }, p50: expect.anything(),
          meanResponseBytes: expect.any(Number) }
      });
      expect(savedUsage.agent.meanResponseBytes).toBeGreaterThan(0);
      const draftQueue = () => win.getByTestId('knowledge-proposals');
      const draftRow = () => draftQueue().getByRole('button', { name: `Review draft: ${draft.title} (Repository)`, exact: true });
      const wikiRow = () => win.getByTestId(/^knowledge-page-/).filter({ hasText: draft.title });
      const wikiDetail = () => win.getByTestId('knowledge-detail');
      const accept = () => wikiDetail().getByRole('button', { name: 'Accept draft', exact: true });
      const expectDraft = async () => {
        await draftRow().waitFor(wait);
        expect(await wikiRow().count()).toBe(0);
        await draftRow().click(wait);
        await wikiDetail().getByText('Review-only draft', { exact: true }).waitFor(wait);
        const text = await wikiDetail().innerText(wait);
        expect(text).toContain(draft.title);
        expect(text).toContain(draft.claim);
        expect(text).toContain(draft.body);
        expect(text).toContain(sourceRef);
        await accept().waitFor(wait);
        expect(await wikiDetail().getByTestId('knowledge-promote').isDisabled()).toBe(true);
      };
      await tab('knowledge');
      await expectDraft();
      await wikiDetail().getByTitle('Back to the list', { exact: true }).click(wait);
      await draftRow().waitFor(wait);

      expect(await readUsage(otherSession.id)).toEqual(offUsage);

      // Priming is computed at session creation. A fresh session (with no turn) gets the known
      // current page but not the draft, so a missing digest cannot make this assertion pass.
      const freshId = await startNamedSession(freshTitle);
      const digest = await win.evaluate(async (id) => (await window.harness.invoke('sessions:get', { id }))?.knowledgeDigest, freshId);
      expect(digest).toContain(currentTitle);
      expect(digest).not.toContain(draft.title);
      expect(digest).not.toContain(receipt.id);
      expect(digest).not.toContain(lesson);
      // Aggregates follow the held session's project; the recent lookup is session-local.
      expect(await readUsage(freshId)).toEqual(savedUsage);
      await expect(fs.stat(path.join(project, KNOWLEDGE_PUBLISH_DIR))).rejects.toMatchObject({ code: 'ENOENT' });

      await app!.close();
      app = null;
      const diskUsage = await fs.readFile(usageFile, 'utf8');
      expect(diskUsage).not.toMatch(/receipt|query|[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}/i);
      for (const content of [recentAgent!.receipt, wikiQuery, emptyQuery, recallQuery, lesson, draft.title, draft.claim,
        title, freshTitle, currentTitle, project, path.basename(project), sessionId, learnedId, receipt.id]) {
        expect(diskUsage).not.toContain(JSON.stringify(content).slice(1, -1));
      }
      win = await launchApp(userData);
      await openKnowledge(win, title);
      await openUsage();
      expect(await tracking().isChecked()).toBe(true);
      expect(await readUsage()).toEqual(savedUsage);
      await usage().getByText(/^No recent agent lookup for this session\./).waitFor(wait);
      await usage().getByRole('region', { name: 'Desktop Evidence', exact: true }).getByText('1 of 2 lookups rated', { exact: true }).waitFor(wait);
      await usage().getByRole('region', { name: 'Agent lookups', exact: true }).getByText('1 of 3 lookups rated', { exact: true }).waitFor(wait);
      const sources = usage().getByRole('table', { name: 'Lookups by returned source', exact: true });
      expect(await sources.getByRole('row', { name: /^Passive learning notes/ }).getByRole('cell').allTextContents()).toEqual(['0', '2']);
      await tab('sources');
      expect(await reflection().inputValue(wait)).toBe('off');
      await tab('memory');
      await expectCandidate();
      expect(await recordIds()).toEqual([learnedId]);
      await tab('knowledge');
      await expectDraft();
      await accept().click(wait);
      await wikiRow().getByText('human-reviewed', { exact: true }).waitFor(wait);
      expect(await draftQueue().count()).toBe(0);
      await wikiRow().click(wait);
      await wikiDetail().getByText('current', { exact: true }).waitFor(wait);
      // Review makes the page current; sharing and publishing still need separate actions.
      const afterReview = await readView();
      expect({ personal: afterReview.personal, shared: afterReview.shared, promotions: afterReview.promotions })
        .toEqual({ personal: [], shared: [], promotions: [] });
      await expect(fs.stat(path.join(project, KNOWLEDGE_PUBLISH_DIR))).rejects.toMatchObject({ code: 'ENOENT' });
      await openUsage();
      await tracking().press('Space', wait);
      await expect.poll(() => tracking().isChecked(), wait).toBe(false);
      await tab('evidence');
      await searchWiki();
      expect(await searchFeedback().count()).toBe(0);
      expect(await readUsage()).toEqual({ ...savedUsage, enabled: false });
      await openUsage();
      await usage().getByRole('button', { name: 'Clear counts', exact: true }).click(wait);
      await usage().getByRole('button', { name: 'Confirm clear counts', exact: true }).click(wait);
      await usage().getByText('No lookups recorded in this period.', { exact: true }).waitFor(wait);
      expect(await readUsage()).toEqual(offUsage);
      expect(JSON.parse(await fs.readFile(usageFile, 'utf8')).projects).toEqual({});
      expect(requests).toEqual([...turns.map(({ prompt }) => prompt), continuation]);
    } finally {
      await app?.close().catch(() => undefined);
      app = null;
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 120_000);

  it('shares only an explicitly promoted lesson and keeps forgotten records gone after restart', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-intelligence-e2e-'));
    const userData = path.join(tmp, 'userData');
    const alpha = path.join(tmp, 'alpha-lab');
    const beta = path.join(tmp, 'beta-lab');
    const outside = path.join(tmp, 'outside-lab');
    const lesson = 'Titanium grounding procedure';
    try {
      await Promise.all([userData, alpha, beta, outside].map((dir) => fs.mkdir(dir, { recursive: true })));
      await fs.writeFile(path.join(userData, 'settings.json'), seedSettings(alpha, { folders: [alpha, beta, outside], mcpDisabledBuiltins: ['gitnexus', 'cua-driver'] }));
      await seedSessions(userData, sessionFor(alpha, 's_intel_alpha', 'Alpha lab session'), sessionFor(beta, 's_intel_beta', 'Beta lab session'), sessionFor(outside, 's_intel_outside', 'Outside lab session'));

      let win = await launchApp(userData);
      const tab = async (view: string) => { await win.getByTestId(`knowledge-view-${view}`).click(); };
      const memoryRow = () => win.getByTestId('memory-row').filter({ hasText: lesson });
      // Opening a project registers its real root, so only a project known on this machine is a
      // possible member. Collection creation never adds the other roots implicitly.
      await openKnowledge(win, 'Beta lab session');
      await tab('collections');
      await win.getByTestId('collections-view').getByText('beta-lab', { exact: true }).first().waitFor();
      await openKnowledge(win, 'Alpha lab session');
      await tab('collections');
      await win.getByTestId('collection-new-name').fill('Shared practices');
      await win.getByTestId('collection-new-create').click();
      const card = win.getByTestId('collection-card').filter({ hasText: 'Shared practices' });
      const projects = card.getByLabel('Add project');
      await projects.selectOption({ label: 'beta-lab' });
      await card.getByTestId('collection-save').click();
      await card.getByLabel('Sharing for beta-lab', { exact: true }).waitFor();

      await tab('memory');
      await win.getByTestId('memory-add').click();
      const form = win.getByTestId('memory-add-form');
      await form.getByLabel('Title').fill(lesson);
      await form.getByRole('textbox').last().fill('Check the titanium grounding lead before calibrating the bench.');
      await form.getByTestId('memory-add-save').click();
      await memoryRow().waitFor();
      expect(await memoryRow().getByTestId('memory-state').innerText()).toBe('verified');
      await memoryRow().getByTestId('memory-promote').click();
      await memoryRow().getByTestId('memory-promote-target').selectOption({ label: 'Shared practices' });
      await memoryRow().getByTestId('memory-promote-confirm').click();
      await expect.poll(() => memoryRow().count()).toBe(2);

      await openKnowledge(win, 'Outside lab session');
      await tab('memory');
      await win.getByTestId('memory-add').waitFor();
      expect(await memoryRow().count()).toBe(0);
      await openKnowledge(win, 'Beta lab session');
      await tab('memory');
      await memoryRow().waitFor();
      expect(await memoryRow().innerText()).toContain('alpha-lab');
      const searchCollection = async () => {
        await tab('evidence');
        await win.getByTestId('evidence-scope').selectOption('collection');
        await win.getByTestId('evidence-query').fill('titanium grounding');
        await win.getByTestId('evidence-search').click();
      };
      await searchCollection();
      await win.getByTestId('evidence-row').filter({ hasText: lesson }).waitFor();
      await tab('memory');
      await memoryRow().getByTestId('memory-revoke').click();
      // Revocation is a retrieval contract, regardless of whether the audit view keeps a row.
      await searchCollection();
      await win.getByText(/No evidence matched/).waitFor();

      await openKnowledge(win, 'Alpha lab session');
      await tab('memory');
      const original = memoryRow().and(win.locator('[data-scope="project"]'));
      await original.getByTestId('memory-forget').click();
      await original.getByTestId('memory-forget-confirm').click();
      await memoryRow().waitFor({ state: 'detached' });

      await app!.close();
      app = null;
      const settingsFile = path.join(userData, 'settings.json');
      const saved = JSON.parse(await fs.readFile(settingsFile, 'utf8')) as Record<string, unknown>;
      await fs.writeFile(settingsFile, JSON.stringify({ ...saved, uiMode: 'zen' }));
      win = await launchApp(userData);
      expect(await win.locator('html').getAttribute('data-ui')).toBe('zen');
      await openKnowledge(win, 'Alpha lab session');
      await tab('evidence');
      await win.getByTestId('evidence-query').fill('titanium grounding');
      await win.getByTestId('evidence-compile').click();
      const packet = win.getByTestId('evidence-packet');
      await packet.waitFor();
      expect(await packet.innerText()).not.toContain(lesson);
      await tab('collections');
      await win.getByTestId('collection-card').filter({ hasText: 'Shared practices' }).waitFor();
    } finally {
      await app?.close().catch(() => undefined);
      app = null;
      await fs.rm(tmp, { recursive: true, force: true });
    }
  }, 90_000);
});
