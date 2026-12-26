import { expect, it } from 'vitest';
import { BUILTIN_APP_PROMPT } from '../src/main/app-instructions';
import { isWorkItem } from '../src/renderer/src/components/transcript/grouping';
import { handoffSuggestion, mergeSuggestion } from '../src/main/merge-suggestion';
import { SessionEndpoints } from '../src/main/mcp/session-endpoints';
import { connectServer } from '../src/main/mcp/client';
import { resolveForSession } from '../src/main/mcp';
import { defaultSettings } from '../src/main/settings';
import path from 'node:path';

const suggestion = { url: 'https://github.com/acme/repo/pull/7', head: 'a'.repeat(40), base: 'main', summary: 'Ship the widget.', reason: 'Access rules changed.' };
const card = { id: 'merge_1', ts: 1, kind: 'info', level: 'info', text: 'Merge requested', mergeRequest: { ...suggestion, sessionId: 's_test', source: 'tool' } } as const;

it('keeps a posted merge request visible after the agent finishes work', () => {
  expect(isWorkItem(card)).toBe(false);
});

it('accepts an optional preferred merge method and rejects unknown fields', () => {
  expect(mergeSuggestion.safeParse({ ...suggestion, method: 'MERGE' }).success).toBe(true);
  expect(mergeSuggestion.safeParse({ ...suggestion, method: 'REBASE' }).success).toBe(false);
  expect(mergeSuggestion.safeParse({ ...suggestion, action: 'confirm' }).success).toBe(false);
});

it('recognizes only a complete, bounded final handoff', () => {
  const text = `Merge handoff: ${suggestion.url} @ ${suggestion.head} -> main\nSummary: Ship the widget.\nWhy you: Access rules changed.`;
  expect(handoffSuggestion(`Done.\n\n${text}`)).toEqual(suggestion);
  expect(BUILTIN_APP_PROMPT).toContain('request_pr_merge');
  expect(BUILTIN_APP_PROMPT).toContain('human merge');
  expect(BUILTIN_APP_PROMPT).toContain('Merge handoff: <URL> @ <40-char head SHA> -> <base>\nSummary: <change>\nWhy you: <reason>');
  for (const block of ['```mermaid\nflowchart LR\n```', '~~~text\n```\n~~~~']) {
    expect(handoffSuggestion(`${block}\n\n${text}`)).toEqual(suggestion);
  }
  for (const block of ['```', '````\n```', '~~~js\n```', '```md\n    ```', '```x```\n```', '<pre>']) {
    expect(handoffSuggestion(`${block}\n\n${text}`), block).toBeUndefined();
  }
  for (const sample of [`> ${text}`, `${text}\nMore.`, text.replace('github.com', 'github.com.example'), text.replace(suggestion.head, 'aaaaaa'), text.replace('main', 'bad branch')]) {
    expect(handoffSuggestion(sample)).toBeUndefined();
  }
});

it('delivers the real MCP tool only to supported harnesses, scopes it and never accepts a decision', async () => {
  const gateway = new SessionEndpoints();
  const received: unknown[] = [];
  let current = true;
  const endpoint = await gateway.open('s', () => current, input => {
    if (!mergeSuggestion.safeParse(input).success) return false;
    received.push(input);
    return true;
  });
  const scope = { cwd: process.cwd(), projectRoot: process.cwd(), sessionId: 's', settings: defaultSettings() };
  const deps = { getSecret: async () => undefined, mergeServerPath: path.resolve('resources/mcp/vocs-merge.mjs'), mergeEndpoint: async () => endpoint };
  try {
    if (!endpoint) throw new Error('Expected merge endpoint');
    for (const headers of [{ authorization: 'Bearer invalid' }, { authorization: `Bearer ${endpoint.token}`, origin: 'https://example.org' }]) {
      const response = await fetch(endpoint.url, { method: 'POST', headers: new Headers(Object.entries(headers)), body: JSON.stringify(suggestion) });
      expect(response.status).toBe(403);
    }
    for (const harness of ['pi', 'claude', 'codex', 'acp', 'antigravity', 'freehand', 'vocs-harness', 'cursor', 'codex-exec'] as const) {
      const server = (await resolveForSession({ ...scope, harness }, deps)).find(s => s.def.id === 'vocs-merge');
      if (harness === 'cursor' || harness === 'codex-exec') { expect(server).toBeUndefined(); continue; }
      expect(server?.secretEnvKeys).toContain('VOCS_MERGE_TOKEN');
      if (harness !== 'pi') continue;
      if (!server) throw new Error('Missing merge tool');
      const connection = await connectServer(server.def, { cwd: scope.cwd });
      try {
        expect(connection.tools.map(t => t.name)).toEqual(['request_pr_merge']);
        expect((await connection.call('request_pr_merge', suggestion)).output).toContain('Not merged');
        const mergeCommit = { ...suggestion, method: 'MERGE' as const };
        expect((await connection.call('request_pr_merge', mergeCommit)).output).toContain('Not merged');
        expect((await connection.call('request_pr_merge', { ...suggestion, action: 'confirm' })).isError).toBe(true);
        current = false;
        expect((await connection.call('request_pr_merge', suggestion)).isError).toBe(true);
        expect(received).toEqual([suggestion, mergeCommit]);
        gateway.revoke('s');
        const disconnected = await connection.call('request_pr_merge', suggestion);
        expect(disconnected.isError).toBe(true);
        expect(disconnected.output).toContain('Could not confirm delivery');
      } finally { await connection.close(); }
    }
    expect((await resolveForSession({ ...scope, harness: 'pi', readOnly: true }, deps)).some(s => s.def.id === 'vocs-merge')).toBe(false);
  } finally { gateway.revoke('s'); }
});
