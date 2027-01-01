/** JavaScript and TypeScript: the scripts of a `package.json`, and tools that are set up without one. */
import type { CheckKind } from '../../../shared/project-verification';
import type { AdapterCheck, AdapterResult, LanguageAdapter, ProjectFolder } from './adapter';

const LOCKFILES: readonly [file: string, tool: string][] = [
  ['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun'], ['package-lock.json', 'npm'], ['npm-shrinkwrap.json', 'npm']
];

/** By the words of a script's name. The first that fits counts. */
const WORDS: readonly [CheckKind, ReadonlySet<string>][] = [
  ['e2e', new Set(['e2e', 'playwright', 'cypress'])],
  ['types', new Set(['typecheck', 'types', 'tsc'])],
  ['lint', new Set(['lint', 'eslint', 'oxlint', 'stylelint'])],
  ['format', new Set(['format', 'fmt', 'prettier'])],
  ['test', new Set(['test', 'tests', 'unit', 'integration', 'vitest', 'jest'])]
];
const FIRST_WORDS: readonly [CheckKind, ReadonlySet<string>][] = [
  ['build', new Set(['build', 'compile', 'bundle'])],
  ['other', new Set(['check', 'checks', 'verify', 'validate', 'ci'])]
];
/** By what it starts. */
const TOOLS: readonly [CheckKind, RegExp][] = [
  ['e2e', /\b(?:playwright test|cypress run)\b/],
  ['test', /\b(?:vitest|jest|mocha|ava|jasmine|tap)\b|\bnode\b.* --test\b|\bbun test\b/],
  ['lint', /\b(?:eslint|oxlint|stylelint|biome (?:check|lint|ci)|standard|xo)\b/],
  ['format', /\b(?:prettier|dprint|oxfmt|biome format)\b/],
  ['build', /\b(?:vite build|electron-vite build|next build|astro build|webpack|rollup|esbuild|tsup|turbo (?:run )?build)\b/],
  ['types', /\b(?:tsc|vue-tsc|svelte-check|tsgo)\b/]
];
/** They change files, never end, or send something out, so they are no checks. */
const NO_CHECK = new Set(['fix', 'write', 'watch', 'dev', 'start', 'serve', 'preview', 'debug', 'release', 'publish', 'deploy', 'update', 'clean', 'install', 'prepare']);
const CHANGES_OR_STAYS = /(?:^|\s)(?:--fix|--write|--watch|-w)(?![\w-])/;
const OUTSIDE = new Set(['live', 'smoke', 'remote', 'staging', 'prod', 'production', 'paid']);

/** Set up, but maybe not started by any script. */
const CONFIGS: readonly [CheckKind, RegExp, string][] = [
  ['types', /^tsconfig\.json$/, 'TypeScript'],
  ['lint', /^(?:eslint\.config\.[cm]?[jt]s|\.eslintrc(?:\.\w+)?|biome\.jsonc?|\.oxlintrc\.json)$/, 'A linter'],
  ['test', /^(?:vitest|jest)\.config\.[cm]?[jt]s$/, 'A test runner'],
  ['e2e', /^(?:playwright|cypress)\.config\.[cm]?[jt]s$/, 'A browser test runner']
];

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function scriptCheck(name: string, body: string, tool: string): AdapterCheck | undefined {
  const words = name.toLowerCase().replace(/type-?checks?|check[-:]types|types?[-:]check/g, 'typecheck').split(/[^a-z0-9]+/).filter(Boolean);
  if (words.some((word) => NO_CHECK.has(word)) || CHANGES_OR_STAYS.test(body) || /no test specified/.test(body)) return undefined;
  const named = WORDS.find(([, set]) => words.some((word) => set.has(word)))?.[0] ?? FIRST_WORDS.find(([, set]) => set.has(words[0] ?? ''))?.[0];
  const started = TOOLS.filter(([, pattern]) => pattern.test(body)).map(([kind]) => kind);
  const kind = named ?? started[0];
  // A formatter changes files unless it is told to only look.
  if (!kind || kind === 'format' && !/(?:--check|--list-different|\s-[cl]\b|\bcheck\b|\bci\b)/.test(body)) return undefined;
  // `tsc` is also how many packages build.
  const agrees = !!named && (started.includes(named) || named === 'build' && started.includes('types'));
  return {
    kind, name, command: `${tool} run ${/^[\w:.-]+$/.test(name) ? name : JSON.stringify(name)}`,
    source: { file: 'package.json', detail: `scripts.${name}: ${body.length > 200 ? `${body.slice(0, 200)}…` : body}` },
    certainty: agrees ? 'sure' : 'likely',
    ...(words.some((word) => OUTSIDE.has(word)) ? { caution: 'Its name suggests that it uses real services.' } : {}),
    inCi: new RegExp(`\\b(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?${escaped(name)}(?![\\w:.-])`)
  };
}

/** The `packages:` list of a `pnpm-workspace.yaml`, which is all of it that matters here. */
function pnpmMembers(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const members: string[] = [];
  for (const line of lines.slice(lines.findIndex((entry) => /^packages\s*:/.test(entry)) + 1 || lines.length)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const entry = /^\s*-\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/.exec(line);
    if (!entry) break;
    members.push(entry[1] ?? entry[2] ?? entry[3] ?? '');
  }
  return members;
}

async function read(folder: ProjectFolder, above: readonly ProjectFolder[]): Promise<AdapterResult> {
  const text = await folder.read('package.json');
  if (text === undefined) return { checks: [] };
  let manifest: unknown;
  try { manifest = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { manifest = undefined; }
  if (!isObject(manifest)) return { checks: [], notes: ['package.json is not valid, so its scripts are unknown.'] };
  const declared = typeof manifest.packageManager === 'string' ? /^(npm|pnpm|yarn|bun)@/.exec(manifest.packageManager)?.[1] : undefined;
  // In a monorepo the lockfile is at the top.
  const tool = declared ?? [folder, ...above].flatMap(({ files }) => LOCKFILES.find(([file]) => files.has(file))?.[1] ?? [])[0] ?? 'npm';
  const scripts = isObject(manifest.scripts) ? Object.entries(manifest.scripts).filter((entry): entry is [string, string] => typeof entry[1] === 'string') : [];
  const checks = scripts.flatMap(([name, body]) => scriptCheck(name, body, tool) ?? []);
  for (const [kind, pattern, what] of CONFIGS) {
    const file = [...folder.files].find((name) => pattern.test(name));
    const starts = TOOLS.find(([of]) => of === kind)?.[1];
    if (file && !checks.some((check) => check.kind === kind) && !scripts.some(([, body]) => starts?.test(body))) checks.push({ kind, name: file, command: null, source: { file, detail: `${what} is set up, but no script starts it.` }, certainty: 'guess' });
  }
  const workspaces = isObject(manifest.workspaces) ? strings(manifest.workspaces.packages) : strings(manifest.workspaces);
  const pnpm = folder.files.has('pnpm-workspace.yaml') ? pnpmMembers(await folder.read('pnpm-workspace.yaml') ?? '') : [];
  const members = [...workspaces, ...pnpm];
  return { ...(typeof manifest.name === 'string' ? { name: manifest.name } : {}), tool, checks, ...(members.length ? { members } : {}) };
}

export const javascript: LanguageAdapter = { language: 'JavaScript or TypeScript', manifests: ['package.json'], read };
