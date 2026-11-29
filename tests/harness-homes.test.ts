/**
 * One resolver for where each harness keeps its home (`src/main/harness-homes.ts`): env override,
 * trimmed, leading tilde expanded, else the dot-folder under home. Callers that used to resolve
 * these themselves (MCP stores, login checks) must agree with it.
 */
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeConfigDir, claudeStateFile, codexHome, expandTilde, piAgentDir, userHome } from '../src/main/harness-homes';
import { globalStores } from '../src/main/mcp/file';
import { claudeHasCredentials, piHasCredentials } from '../src/main/runtime';

const home = path.join(os.tmpdir(), 'vocs-harness-home');

afterEach(() => {
  vi.unstubAllEnvs();
});

const harnesses = [
  { name: 'Claude', variable: 'CLAUDE_CONFIG_DIR', resolve: claudeConfigDir, fallback: path.join(home, '.claude') },
  { name: 'Codex', variable: 'CODEX_HOME', resolve: codexHome, fallback: path.join(home, '.codex') },
  { name: 'pi', variable: 'PI_CODING_AGENT_DIR', resolve: piAgentDir, fallback: path.join(home, '.pi', 'agent') }
] as const;

describe.each(harnesses)('$name home', ({ variable, resolve, fallback }) => {
  it('falls back to the dot-folder under home when unset, empty or whitespace', () => {
    expect(resolve({ env: {}, home })).toBe(fallback);
    expect(resolve({ env: { [variable]: '' }, home })).toBe(fallback);
    expect(resolve({ env: { [variable]: '   ' }, home })).toBe(fallback);
  });

  it('uses the override verbatim once trimmed', () => {
    const custom = path.join(os.tmpdir(), 'custom home');
    expect(resolve({ env: { [variable]: custom }, home })).toBe(custom);
    expect(resolve({ env: { [variable]: `  ${custom}\t` }, home })).toBe(custom);
  });

  it('expands a leading tilde against home, in either separator', () => {
    expect(resolve({ env: { [variable]: '~' }, home })).toBe(home);
    expect(resolve({ env: { [variable]: '~/cfg' }, home })).toBe(path.join(home, 'cfg'));
    expect(resolve({ env: { [variable]: '~\\cfg' }, home })).toBe(path.join(home, 'cfg'));
    expect(resolve({ env: { [variable]: ' ~/cfg ' }, home })).toBe(path.join(home, 'cfg'));
    // Only a leading `~` segment is special.
    expect(resolve({ env: { [variable]: '~other/cfg' }, home })).toBe('~other/cfg');
  });

  it('derives home from the injected env when no home is passed', () => {
    expect(resolve({ env: { USERPROFILE: home } })).toBe(fallback);
    expect(resolve({ env: { HOME: home } })).toBe(fallback);
    expect(resolve({ env: { HOME: home, [variable]: '~/x' } })).toBe(path.join(home, 'x'));
  });
});

describe('userHome and expandTilde', () => {
  it('prefers USERPROFILE, then HOME, then the OS, ignoring empty values', () => {
    expect(userHome({ USERPROFILE: 'C:\\Users\\u', HOME: '/home/u' })).toBe('C:\\Users\\u');
    expect(userHome({ HOME: '/home/u' })).toBe('/home/u');
    expect(userHome({ USERPROFILE: '', HOME: '/home/u' })).toBe('/home/u');
    expect(userHome({})).toBe(os.homedir());
  });

  it('leaves paths without a leading tilde alone', () => {
    expect(expandTilde('/abs/~/x', home)).toBe('/abs/~/x');
    expect(expandTilde('rel', home)).toBe('rel');
  });
});

describe('Claude state file', () => {
  it('lives in CLAUDE_CONFIG_DIR when set, else directly under home', () => {
    expect(claudeStateFile({ env: {}, home })).toBe(path.join(home, '.claude.json'));
    expect(claudeStateFile({ env: { CLAUDE_CONFIG_DIR: ' ~/claude-cfg ' }, home })).toBe(path.join(home, 'claude-cfg', '.claude.json'));
  });
});

describe('callers resolve through the shared homes', () => {
  it('the global MCP stores honour CODEX_HOME and a tilde CLAUDE_CONFIG_DIR', () => {
    vi.stubEnv('CODEX_HOME', ' ~/codex-home ');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '~/claude-home');
    const stores = Object.fromEntries(globalStores(home).map((s) => [s.id, s.path]));
    expect(stores.codex).toBe(path.join(home, 'codex-home', 'config.toml'));
    expect(stores.claude).toBe(path.join(home, 'claude-home', '.claude.json'));
    expect(stores.cursor).toBe(path.join(home, '.cursor', 'mcp.json'));
  });

  it('the global MCP stores default under home', () => {
    vi.stubEnv('CODEX_HOME', '');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '');
    const stores = Object.fromEntries(globalStores(home).map((s) => [s.id, s.path]));
    expect(stores.codex).toBe(path.join(home, '.codex', 'config.toml'));
    expect(stores.claude).toBe(path.join(home, '.claude.json'));
  });

  it('login checks read the trimmed, tilde-expanded config dirs', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vocs-harness-login-'));
    try {
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
      vi.stubEnv('OPENAI_API_KEY', '');
      vi.stubEnv('OPENROUTER_API_KEY', '');
      vi.stubEnv('USERPROFILE', root);
      vi.stubEnv('HOME', root);
      await fs.mkdir(path.join(root, 'claude-cfg'), { recursive: true });
      await fs.writeFile(path.join(root, 'claude-cfg', '.credentials.json'), '{}');
      await fs.mkdir(path.join(root, 'pi-agent'), { recursive: true });
      await fs.writeFile(path.join(root, 'pi-agent', 'auth.json'), JSON.stringify({ anthropic: { type: 'oauth' } }));

      // Was read untrimmed: a stray space in CLAUDE_CONFIG_DIR hid an existing login.
      vi.stubEnv('CLAUDE_CONFIG_DIR', ` ${path.join(root, 'claude-cfg')} `);
      expect(await claudeHasCredentials()).toBe(true);
      vi.stubEnv('CLAUDE_CONFIG_DIR', '~/claude-cfg');
      expect(await claudeHasCredentials()).toBe(true);
      vi.stubEnv('CLAUDE_CONFIG_DIR', '~/nowhere');
      expect(await claudeHasCredentials()).toBe(false);

      vi.stubEnv('PI_CODING_AGENT_DIR', ' ~/pi-agent ');
      expect(await piHasCredentials()).toBe(true);
      vi.stubEnv('PI_CODING_AGENT_DIR', '~/nowhere');
      expect(await piHasCredentials()).toBe(false);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
