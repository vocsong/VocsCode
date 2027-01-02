import { realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ClaudeAdapter } from '../src/main/harness/claude';
import type { SessionMeta } from '../src/shared/types';
import { makeTestHarnessContext } from './support/harness-context';
import { createTempDirs } from './support/temp-dir';

const temp = createTempDirs('compute-restrictions-');
it('forces the real Claude pre-tool gate even if a remote prompt requests a shell or a reusable grant', async () => {
  const cwd = await realpath(temp());
  await writeFile(join(cwd, 'file'), 'before');
  const meta: SessionMeta = {
    id: 'host', title: 'test', createdAt: 0, updatedAt: 0, cwd, status: 'idle', harnessRef: {},
    config: { harness: 'claude', projectRoot: cwd, permissionMode: 'ask' },
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 },
  };
  let active = true;
  const approve = vi.fn(async () => ({ optionId: 'allow' }));
  const adapter = new ClaudeAdapter(makeTestHarnessContext({
    session: () => meta, sessionDir: cwd, requestApproval: approve,
    settings: () => ({ claude: { settingSources: ['project'] }, providers: [] }) as never,
    runtime: { resolve: () => ({ path: process.execPath, source: 'system' }) },
    authorizeCompute: () => { if (!active) throw Error('revoked'); },
  }));
  type Hook = (input: unknown) => Promise<{ hookSpecificOutput: { permissionDecision: string } }>;
  const options = await (adapter as unknown as { buildOptions(): Promise<{ hooks: { PreToolUse: [{ hooks: [Hook] }] } }> }).buildOptions();
  expect(options).toMatchObject({ tools: ['Read', 'Edit', 'Write'], settingSources: [], strictMcpConfig: true, permissionMode: 'default' });
  const call = async (name: string, file: string) => (await options.hooks.PreToolUse[0].hooks[0]({
    hook_event_name: 'PreToolUse', tool_name: name, tool_use_id: name, tool_input: { file_path: file, content: 'after' },
  })).hookSpecificOutput.permissionDecision;
  for (const name of ['Bash', 'Agent', 'mcp__desktop__click']) expect(await call(name, 'file')).toBe('deny');
  expect(await call('Read', '../outside')).toBe('deny');
  expect(await call('Write', '.git/config')).toBe('deny');
  expect(await call('Write', 'file')).toBe('allow');
  expect(approve).toHaveBeenCalledWith(expect.objectContaining({ options: [expect.objectContaining({ kind: 'allow' }), expect.objectContaining({ kind: 'deny' })] }));
  active = false;
  expect(await call('Read', 'file')).toBe('deny');
});
