/**
 * Pins what every Markdown frontmatter consumer makes of the same inputs, so the one shared splitter
 * can replace their copies without moving a byte. Two file snapshots carry the pins:
 * `consumers.json` (a shared table of edge cases, run through every consumer) and `real-inputs.json`
 * (the bundled skills, the built-in skill, the Pi agent templates and a sample of real wiki pages).
 * A diff in either is a behaviour change, not a refactor. The last block checks the standalone
 * scripts against the corresponding app readers on the same inputs.
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadPages, parseFrontmatter as parseMcpFrontmatter } from '../resources/mcp/vocs-memory.mjs';
import { SharedSkillsStore } from '../src/main/shared-skills';
import { parseFrontmatter as parseSkillFrontmatter } from '../src/main/skills';
import { parseAgentFile as parseAppAgentFile } from '../src/shared/agent-files';
import { parseClaudeAgentFile, withClaudeAgentModel } from '../src/shared/claude-agent-files';
import { FRONTMATTER_DIALECTS, splitFrontmatter } from '../src/shared/frontmatter';
import { parseFrontmatter as parseKnowledgeFrontmatter, parseKnowledgeDocument } from '../src/shared/knowledge';
import { parseAgentFile as parsePiAgentFile, parseFrontmatter as parsePiFrontmatter } from '../resources/pi/subagent-agents';

const REPO = process.cwd();
const FIXTURES = path.join(REPO, 'tests', 'fixtures', 'frontmatter');
const FM = 'name: demo\ndescription: A demo skill';
const BODY = '# Demo\n\nBody text.\n';
const crlf = (text: string) => text.replace(/\n/g, '\r\n');

/** One input per edge the consumers are known (or suspected) to disagree on. */
const FRONTMATTER_CASES: Record<string, string> = {
  lf: `---\n${FM}\n---\n${BODY}`,
  crlf: crlf(`---\n${FM}\n---\n${BODY}`),
  bom: `\uFEFF---\n${FM}\n---\n${BODY}`,
  'bom-crlf': `\uFEFF${crlf(`---\n${FM}\n---\n${BODY}`)}`,
  'mixed-endings': `---\r\nname: demo\ndescription: A demo skill\r\n---\n${BODY}`,
  'no-closing-fence': `---\n${FM}\n${BODY}`,
  'empty-frontmatter': `---\n---\n${BODY}`,
  'empty-frontmatter-then-rule': `---\n---\n${BODY}\n---\n\nAfter the rule.\n`,
  'blank-line-frontmatter': `---\n\n---\n${BODY}`,
  'rule-in-body': `---\n${FM}\n---\n${BODY}\n---\n\nAfter the rule.\n`,
  'trailing-space-opening': `--- \t\n${FM}\n---\n${BODY}`,
  'trailing-space-closing': `---\n${FM}\n---  \n${BODY}`,
  'trailing-space-closing-crlf': crlf(`---\n${FM}\n---\t\n${BODY}`),
  'closing-at-eof': `---\n${FM}\n---`,
  'closing-at-eof-crlf': crlf(`---\n${FM}\n---`),
  'closing-at-eof-trailing-space': `---\n${FM}\n---  `,
  'leading-blank-lines': `\n\n---\n${FM}\n---\n${BODY}`,
  'indented-fences': `  ---\n${FM}\n  ---\n${BODY}`,
  'four-dash-closing': `---\n${FM}\n----\n${BODY}`,
  'closing-with-text': `---\n${FM}\n--- end\n${BODY}`,
  'body-glued-to-fence': `---\n${FM}\n---${BODY}`,
  'block-scalar-swallows-indented-fence': `---\nname: demo\ndescription: >\n  folded\n  ---\nmodel: a/b\n---\n${BODY}`,
  'explicit-powershell': `---\n${FM}\ntools: read, powershell\n---\n${BODY}`,
  'no-frontmatter': BODY,
  'fence-only': '---',
  'fence-and-newline': '---\n',
  empty: ''
};

/** JSON with the BOM spelled out, so the snapshot files stay readable. */
function stable(value: unknown): string {
  return `${JSON.stringify(value, null, 2).replace(/\uFEFF/g, '\\ufeff')}\n`;
}

/** Runs the built-in skill module against a document of our choosing, through its real `?raw` import. */
async function housekeepFrom(document: string): Promise<string> {
  vi.resetModules();
  vi.doMock('../resources/skills/housekeep/SKILL.md?raw', () => ({ default: document }));
  try {
    return (await import('../src/shared/built-in-skills')).HOUSEKEEP_SKILL;
  } finally {
    vi.doUnmock('../resources/skills/housekeep/SKILL.md?raw');
    vi.resetModules();
  }
}

let tmp: string;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'vocs-frontmatter-'));
});

afterAll(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

/** The shared-skill catalog only reads from disk, so each input gets its own catalog root. */
async function sharedSkill(name: string, text: string): Promise<unknown> {
  const root = await fs.mkdtemp(path.join(tmp, 'shared-'));
  await fs.mkdir(path.join(root, name));
  await fs.writeFile(path.join(root, name, 'SKILL.md'), text);
  const store = new SharedSkillsStore(path.join(root, '..', `${path.basename(root)}-approvals.json`), root);
  try {
    const doc = await store.read(name);
    await store.review({ name, revision: doc.revision, enabled: true });
    const resolved = await store.resolve(name);
    return { description: doc.description, body: resolved.content };
  } catch (error) {
    return { refused: error instanceof Error ? error.message : String(error) };
  }
}

function piUsesDefaultTools(fields: Record<string, string>): boolean {
  const declared = fields.tools?.trim();
  return !declared || declared === '*';
}

/** Normalize the platform difference only for the default, never for explicit frontmatter tools. */
function piRuntimeAgent(...args: Parameters<typeof parsePiAgentFile>): unknown {
  const agent = parsePiAgentFile(...args);
  if (!agent || !piUsesDefaultTools(parsePiFrontmatter(args[0]).fields)) return agent;
  return { ...agent, tools: agent.tools.filter((tool) => tool !== 'powershell') };
}

async function everyConsumer(text: string, skillName = 'demo'): Promise<Record<string, unknown>> {
  return {
    skills: parseSkillFrontmatter(text),
    builtInSkill: await housekeepFrom(text),
    knowledge: parseKnowledgeFrontmatter(text),
    memoryMcp: parseMcpFrontmatter(text),
    piRuntime: parsePiFrontmatter(text),
    piRuntimeAgent: piRuntimeAgent(text, 'agent.md'),
    appAgentFile: parseAppAgentFile(text),
    claudeAgentFile: parseClaudeAgentFile(text),
    claudeAgentModel: withClaudeAgentModel(text, 'sonnet'),
    sharedSkill: await sharedSkill(skillName, text)
  };
}

async function files(dir: string, keep: (file: string) => boolean): Promise<string[]> {
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && keep(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort((a, b) => a.localeCompare(b));
}

const rel = (file: string) => path.relative(REPO, file).replace(/\\/g, '/');

describe('frontmatter consumers today', () => {
  it('pins every consumer on the shared edge-case table', async () => {
    const table: Record<string, unknown> = {};
    for (const [name, text] of Object.entries(FRONTMATTER_CASES)) table[name] = await everyConsumer(text);
    await expect(stable(table)).toMatchFileSnapshot('./fixtures/frontmatter/consumers.json');
  });

  it('pins what the real skills, agent templates and wiki pages parse to', async () => {
    const out: Record<string, unknown> = {};
    for (const file of await files(path.join(REPO, 'resources', 'skills'), (name) => name === 'SKILL.md')) {
      const text = await fs.readFile(file, 'utf8');
      out[rel(file)] = { skills: parseSkillFrontmatter(text), sharedSkill: await sharedSkill(path.basename(path.dirname(file)), text) };
    }
    out['built-in:housekeep'] = (await import('../src/shared/built-in-skills')).HOUSEKEEP_SKILL;
    for (const file of await files(path.join(REPO, 'resources', 'pi', 'agents'), (name) => name.endsWith('.md'))) {
      const text = await fs.readFile(file, 'utf8');
      out[rel(file)] = { piRuntimeAgent: piRuntimeAgent(text, rel(file), 'template'), appAgentFile: parseAppAgentFile(text) };
    }
    for (const file of await files(path.join(FIXTURES, 'wiki'), (name) => name.endsWith('.md'))) {
      const text = await fs.readFile(file, 'utf8');
      const page = path.relative(path.join(FIXTURES, 'wiki'), file).replace(/\\/g, '/');
      out[rel(file)] = { knowledge: parseKnowledgeDocument(text, page), memoryMcp: parseMcpFrontmatter(text) };
    }
    expect(Object.keys(out).filter((key) => key.includes('/wiki/')).length).toBeGreaterThanOrEqual(5);
    await expect(stable(out)).toMatchFileSnapshot('./fixtures/frontmatter/real-inputs.json');
  });
});

async function inputs(dir: string): Promise<[string, string][]> {
  const found = await files(dir, (name) => name.endsWith('.md'));
  return Promise.all(found.map(async (file): Promise<[string, string]> => [rel(file), await fs.readFile(file, 'utf8')]));
}

describe('standalone scripts match the corresponding app readers', () => {
  it('resources/mcp/vocs-memory.mjs reads every case and wiki page like src/shared/knowledge.ts', async () => {
    const all = [...Object.entries(FRONTMATTER_CASES), ...await inputs(path.join(FIXTURES, 'wiki'))];
    for (const [name, text] of all) {
      const block = splitFrontmatter(text.replace(/\r\n/g, '\n'), FRONTMATTER_DIALECTS.knowledge);
      const copy = parseMcpFrontmatter(text);
      expect(copy, name).toEqual(parseKnowledgeFrontmatter(text));
      expect(copy === null, name).toBe(block === null);
    }
  });

  it('the standalone wiki loader preserves the identity, scope, evidence count and body of the fixture pages', async () => {
    const root = path.join(FIXTURES, 'wiki');
    const fixtures = await inputs(root);
    const loaded = new Map((await loadPages({ root })).map((page) => [page.abs, page]));
    expect(loaded.size).toBe(fixtures.length);
    for (const [name, text] of fixtures) {
      const file = path.join(REPO, name);
      const knowledge = parseKnowledgeDocument(text, path.relative(root, file));
      if (!knowledge) throw new Error(`Invalid wiki fixture: ${name}`);
      const { id, title, kind, status, scope, branch, evidenceCount } = knowledge.meta;
      expect(loaded.get(file), name).toMatchObject({
        id, title, kind, status, scope, branch, evidenceCount, body: knowledge.body
      });
    }
  });

  it('the Pi runtime and the app agent-file reader agree on every case and template', async () => {
    const all = [...Object.entries(FRONTMATTER_CASES), ...await inputs(path.join(REPO, 'resources', 'pi', 'agents'))];
    for (const [name, text] of all) {
      const raw = parsePiFrontmatter(text);
      const runtime = parsePiAgentFile(text);
      const app = parseAppAgentFile(text);
      expect(app?.fields.name ?? null, name).toBe(runtime?.name ?? null);
      if (app && runtime) {
        // The editor preserves an empty prompt/description and a raw model reference rather than applying runtime defaults.
        const { tools, ...fields } = app.fields;
        expect(app.prompt, name).toBe(raw.body);
        expect(fields, name).toEqual({
          name: runtime.name,
          description: raw.fields.description?.trim() ?? '',
          model: raw.fields.model?.trim() || undefined,
          promptMode: runtime.promptMode,
          mcp: runtime.mcp
        });
        const runtimeTools = piUsesDefaultTools(raw.fields) && process.platform !== 'win32'
          ? tools.filter((tool) => tool !== 'powershell')
          : tools;
        expect(runtime.tools, name).toEqual(runtimeTools);
      }
    }
  });

  it('reports the fence offsets a line-surgical rewrite needs', () => {
    const text = '﻿---\r\nname: a\r\n--- note\r\nbody\r\n';
    expect(splitFrontmatter(text, FRONTMATTER_DIALECTS.claudeAgent)).toEqual({
      bom: '﻿', newline: '\r\n', frontmatter: 'name: a', fenceEnd: text.indexOf('--- note') + 3, bodyStart: text.indexOf('body'), body: 'body\r\n'
    });
  });
});
