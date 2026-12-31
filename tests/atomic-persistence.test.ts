/**
 * Whole-file rewrites of user data are atomic (temp file, fsync, rename): a failed or interrupted
 * write keeps the previous file, the next write recovers, and nothing is left behind. The scan at
 * the end keeps new raw `fs.writeFile` calls out of `src/main` unless they are reviewed below.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs, readdirSync, readFileSync, statSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionStore } from '../src/main/store';
import { writeProjectMcp, readProjectMcp } from '../src/main/mcp/file';
import { createClaudeAgent, setClaudeAgentModel } from '../src/main/claude-agents';
import { installAgentOverride, installPiSubagentsReportUsage } from '../src/main/pi-agents';
import { PiConfigStore } from '../src/main/pi-config';
import type { McpServerDef, SessionMeta, TranscriptItem } from '../src/shared/types';
import { injectDiskFull } from './support/disk-full';

const roots: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-atomic-'));
  roots.push(dir);
  return dir;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function meta(id: string): SessionMeta {
  return {
    id,
    title: `Session ${id}`,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    config: { harness: 'native', permissionMode: 'ask', projectRoot: '/repo' },
    cwd: '/repo',
    status: 'idle',
    harnessRef: {},
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 }
  } as SessionMeta;
}
const user = (text: string): TranscriptItem => ({ id: `u_${text}`, kind: 'user', ts: 1, text });
const assistant = (text: string): TranscriptItem => ({ id: `a_${text}`, kind: 'assistant', ts: 2, text });
const leftovers = async (dir: string) => (await fs.readdir(dir)).filter((name) => name.endsWith('.tmp'));

describe('SessionStore.rewriteTranscript', () => {
  it('keeps the old transcript when the rewrite fails, then recovers on the next write and across a restart', async () => {
    const root = await tempDir();
    const store = new SessionStore(root);
    await store.upsert(meta('s1'));
    await store.appendTranscript('s1', user('one'));
    await store.appendTranscript('s1', assistant('two'));
    const file = path.join(store.sessionDir('s1'), 'transcript.jsonl');
    const before = await fs.readFile(file, 'utf8');

    await injectDiskFull();
    // A clear (empty rewrite) is the destructive case: a truncate-in-place write loses everything.
    await expect(store.rewriteTranscript('s1', [])).rejects.toThrow('injected disk full');
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect((await store.readTranscript('s1')).map((i) => i.id)).toEqual(['u_one', 'a_two']);
    expect(await leftovers(store.sessionDir('s1'))).toEqual([]);

    // The per-session chain is not wedged by the failure: queued work after it lands in order.
    const append = store.appendTranscript('s1', user('three'));
    const rewrite = store.rewriteTranscript('s1', [assistant('kept')]);
    await Promise.all([append, rewrite]);
    expect((await store.readTranscript('s1')).map((i) => i.id)).toEqual(['a_kept']);

    const restarted = new SessionStore(root);
    await restarted.load();
    expect((await restarted.readTranscript('s1')).map((i) => i.id)).toEqual(['a_kept']);
    expect(await leftovers(store.sessionDir('s1'))).toEqual([]);
  });

  it('still waits for a pending append before rewriting', async () => {
    const store = new SessionStore(await tempDir());
    await store.upsert(meta('s2'));
    const pending = store.appendTranscript('s2', user('stale'));
    await store.rewriteTranscript('s2', [assistant('fresh')]);
    await pending;
    expect((await store.readTranscript('s2')).map((i) => i.id)).toEqual(['a_fresh']);
  });

  it('writeBlob keeps the previous blob when a write fails', async () => {
    const store = new SessionStore(await tempDir());
    await store.upsert(meta('s3'));
    await store.writeBlob('s3', 'fork-context.md', 'original context');
    await injectDiskFull();
    await expect(store.writeBlob('s3', 'fork-context.md', 'replacement')).rejects.toThrow('injected disk full');
    expect(await store.readBlob('s3', 'fork-context.md')).toBe('original context');
    await store.writeBlob('s3', 'fork-context.md', 'recovered');
    expect(await store.readBlob('s3', 'fork-context.md')).toBe('recovered');
  });
});

describe('other whole-file rewrites of user data', () => {
  it('a failed .mcp.json save keeps the previous file readable', async () => {
    const cwd = await tempDir();
    const server = (id: string): McpServerDef => ({ id, name: id, transport: 'stdio', command: 'node', args: [], enabled: true }) as McpServerDef;
    expect((await writeProjectMcp(cwd, [server('first')])).ok).toBe(true);
    await injectDiskFull();
    const failed = await writeProjectMcp(cwd, [server('second')]);
    expect(failed).toMatchObject({ ok: false, error: 'injected disk full' });
    const after = await readProjectMcp(cwd);
    expect(after.error).toBeUndefined();
    expect(after.servers.map((s) => s.id)).toEqual(['first']);
    expect(await leftovers(cwd)).toEqual([]);
  });

  // POSIX permissions: Windows has no mode bits to carry, and CI runs this on Ubuntu.
  it.skipIf(process.platform === 'win32')('a save keeps a restricted .mcp.json restricted', async () => {
    const cwd = await tempDir();
    const file = path.join(cwd, '.mcp.json');
    await fs.writeFile(file, '{"mcpServers":{}}\n', { mode: 0o600 });
    await fs.chmod(file, 0o600);
    expect((await writeProjectMcp(cwd, [])).ok).toBe(true);
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  });


  it('a failed pi override install leaves no torn file, so the next start installs it', async () => {
    const dir = await tempDir();
    await injectDiskFull();
    await expect(installAgentOverride(dir, 'Explore.md', 'managed content')).rejects.toThrow('injected disk full');
    const retry = await installAgentOverride(dir, 'Explore.md', 'managed content');
    expect(retry).toMatchObject({ written: true, skipped: null });
    expect(await fs.readFile(path.join(dir, 'Explore.md'), 'utf8')).toBe('managed content');
  });

  it('a failed pi-subagents settings merge keeps the user settings', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'subagents.json');
    await fs.writeFile(file, JSON.stringify({ maxDepth: 3 }), 'utf8');
    await injectDiskFull();
    await expect(installPiSubagentsReportUsage(dir)).rejects.toThrow('injected disk full');
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ maxDepth: 3 });
    expect(await installPiSubagentsReportUsage(dir)).toBe(true);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ maxDepth: 3, reportUsage: true });
  });

  it('a failed pi prompt save keeps the previous prompt file', async () => {
    const agentDir = await tempDir();
    const store = new PiConfigStore({ env: { PI_CODING_AGENT_DIR: agentDir }, home: agentDir });
    await store.writePrompt('AGENTS.md', 'Original pi rules.');
    await injectDiskFull();
    await expect(store.writePrompt('AGENTS.md', 'Lost rules.')).rejects.toThrow('injected disk full');
    expect(await fs.readFile(path.join(agentDir, 'AGENTS.md'), 'utf8')).toBe('Original pi rules.');
    await store.writePrompt('AGENTS.md', 'Recovered pi rules.');
    expect(await fs.readFile(path.join(agentDir, 'AGENTS.md'), 'utf8')).toBe('Recovered pi rules.');
  });
});

describe('Claude agent definitions in the project', () => {
  const definition = ['---', '# written by hand', 'name: Explore', 'description: Searches the repo', 'model: old-model', '---', '', 'You search the repo.', ''].join('\r\n');
  const changed = definition.replace('old-model', 'new-model');
  async function claudeDefinition(): Promise<{ root: string; dir: string; file: string }> {
    const root = await tempDir();
    const dir = path.join(root, '.claude', 'agents');
    const file = path.join(dir, 'Explore.md');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(file, definition, 'utf8');
    return { root, dir, file };
  }

  it('a failed model change keeps the whole Claude definition and says so, and the next one lands', async () => {
    const { root, dir, file } = await claudeDefinition();
    await injectDiskFull();
    expect(await setClaudeAgentModel(root, 'Explore', 'new-model')).toEqual({ ok: false, error: 'injected disk full' });
    expect(await fs.readFile(file, 'utf8')).toBe(definition);
    expect(await setClaudeAgentModel(root, 'Explore', 'new-model')).toEqual({ ok: true });
    expect(await fs.readFile(file, 'utf8')).toBe(changed);
    expect(await fs.readdir(dir)).toEqual(['Explore.md']);
  });

  it('a failed new Claude definition leaves no file, so the same name can be created again', async () => {
    const root = await tempDir();
    const draft = { name: 'reviewer', description: 'Reviews a diff', prompt: 'You review.' };
    await injectDiskFull();
    expect(await createClaudeAgent(root, draft)).toEqual({ ok: false, error: 'injected disk full' });
    expect(await fs.readdir(path.join(root, '.claude', 'agents'))).toEqual([]);
    expect((await createClaudeAgent(root, draft)).ok).toBe(true);
  });

  it('a read-only Claude definition is not replaced', async () => {
    const { root, file } = await claudeDefinition();
    await fs.chmod(file, 0o444);
    try {
      expect((await setClaudeAgentModel(root, 'Explore', 'new-model')).ok).toBe(false);
      expect(await fs.readFile(file, 'utf8')).toBe(definition);
    } finally {
      await fs.chmod(file, 0o644);
    }
  });

  // Making a file link needs a special right on Windows; CI runs these on Ubuntu.
  it.skipIf(process.platform === 'win32')('a linked Claude definition stays a link, and its target gets the change and keeps its permissions', async () => {
    const { root, file } = await claudeDefinition();
    const target = path.join(await tempDir(), 'shared.md');
    await fs.rename(file, target);
    await fs.chmod(target, 0o600);
    await fs.symlink(target, file);
    expect(await setClaudeAgentModel(root, 'Explore', 'new-model')).toEqual({ ok: true });
    expect(await fs.readlink(file)).toBe(target);
    expect(await fs.readFile(target, 'utf8')).toBe(changed);
    expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('a new Claude definition does not replace a link whose target is missing', async () => {
    const { root, file } = await claudeDefinition();
    const target = path.join(root, 'gone.md');
    await fs.rm(file);
    await fs.symlink(target, file);
    const result = await createClaudeAgent(root, { name: 'Explore', description: 'd', prompt: 'p' }, [], { override: true });
    expect(result).toEqual({ ok: false, error: 'Explore.md is a link to a file that does not exist.' });
    expect(await fs.readlink(file)).toBe(target);
  });
});

/**
 * Raw whole-file writes left in `src/main`, each reviewed. A crash between truncate and write
 * loses the old contents, so anything holding user data goes through `writeText`/`writeJson`
 * (`src/main/util/fs.ts`) instead. Counts are exact: a new raw write needs a reason here.
 */
const RAW_WRITE_ALLOWLIST: Record<string, { count: number; why: string }> = {
  'agent-files.ts': { count: 5, why: 'project agent files and .gitignore lines; follow-up candidate for writeText' },
  'agents/pi-runtime.ts': { count: 3, why: 'Vox Bot launch files regenerated on every start' },
  'review/files.ts': { count: 1, why: 'pointer to the project’s objects in a temporary repository: made once in a new folder, removed after the review' },
  'review/snapshot.ts': { count: 2, why: 'review copy of a commit: made once in a new folder, checked by hash, never rewritten' },
  'dictation/local.ts': { count: 1, why: 'install marker in a staging dir that is renamed into place' },
  'handlers/sessions.ts': { count: 1, why: 'Markdown export to a path the user picked in a save dialog' },
  'harness-setup.ts': { count: 1, why: 'generated install script, rewritten before each run' },
  'harness/acp.ts': { count: 1, why: 'the agent\'s own fs/write_text_file request, written as asked' },
  'harness/codex-provider.ts': { count: 1, why: 'temporary image attachment for one turn' },
  'harness/pi-launch.ts': { count: 5, why: 'per-launch runtime state files regenerated on every start' },
  'intelligence/graph-snapshot.ts': { count: 3, why: 'scratch repository and exclusive (wx) object writes' },
  'intelligence/graphify.ts': { count: 1, why: 'exclusive (wx) write to a fresh name, renamed into place' },
  'message-files.ts': { count: 1, why: 'exclusive (wx) attachment copy to a fresh name' },
  'skill-pack.ts': { count: 1, why: 'bundled skill files, reinstalled when their hash differs' },
  'skills.ts': { count: 1, why: 'new SKILL.md created by the user; follow-up candidate for writeText' },
  'window.ts': { count: 1, why: 'debug screenshot behind VOCS_CODE_SCREENSHOT' }
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

describe('raw whole-file writes in src/main', () => {
  it('only the reviewed allowlist writes files in place', () => {
    const mainDir = path.join(__dirname, '..', 'src', 'main');
    const found: Record<string, number> = {};
    for (const file of sourceFiles(mainDir)) {
      const text = readFileSync(file, 'utf8');
      // `fs.writeFile(`, a bare imported `writeFile(` and any `writeFileSync(`; `handle.writeFile(` on an opened (temp) FileHandle is not a truncating path write.
      const hits = [...text.matchAll(/\b(?:(\w+)\.)?writeFile(?:Sync)?\(/g)].filter((m) => m[1] !== 'handle').length;
      if (hits) found[path.relative(mainDir, file).split(path.sep).join('/')] = hits;
    }
    delete found['util/fs.ts']; // the atomic helpers themselves
    const expected = Object.fromEntries(Object.entries(RAW_WRITE_ALLOWLIST).map(([file, entry]) => [file, entry.count]));
    expect(found).toEqual(expected);
  });
});
