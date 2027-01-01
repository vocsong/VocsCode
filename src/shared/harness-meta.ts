import type { EffortLevel, HarnessDescriptor, HarnessId, ModelInfo, PermissionMode } from './types';

export const NATIVE_RETIRED = 'Native loop is retired. Choose another harness to continue.';

/**
 * Everything fixed the app knows about each harness, in the order the harnesses are offered. Leaving
 * one out, or filing it under another's id, is a type error. What only the main process may load
 * (adapters, model lists) is in main/harness/registry.ts.
 */
export const HARNESS_BY_ID: { [K in HarnessId]: HarnessDescriptor & { id: K } } = {
  pi: {
    id: 'pi',
    name: 'Pi',
    tagline: 'Minimal, hackable, any provider',
    vendor: 'Mario Zechner / community',
    description:
      "Runs the pi coding agent in RPC mode. Model-agnostic through pi's provider registry (Anthropic, OpenAI, Codex OAuth, Google, DeepSeek, OpenRouter, Ollama, custom). Approvals are added by a bundled pi extension.",
    docsUrl: 'https://github.com/badlogic/pi-mono',
    chartSlot: 5,
    instructions: 'pi',
    binary: 'pi',
    installId: 'pi',
    loginId: 'pi',
    capabilities: {
      streaming: true,
      approvals: true,
      steer: true,
      queue: true,
      interrupt: true,
      liveModelSwitch: true,
      effort: true,
      images: true,
      dropsUnsupportedImages: true,
      resume: true,
      fork: true,
      plan: true,
      costReporting: true,
      // `--append-system-prompt`, so the session's own prompt is never replaced.
      systemPrompt: true,
      // Injected through the bundled vocs-code-mcp extension, which registers each MCP tool with pi.
      mcp: 'inject',
      slashCommands: 'listed',
      permissionModes: ['ask', 'accept-edits', 'plan', 'auto', 'full-auto'],
      modelSource: 'harness',
      fastMode: true,
      sharedSkills: true
    }
  },
  claude: {
    id: 'claude',
    name: 'Claude Agent SDK',
    short: 'Claude',
    tagline: 'Claude Code harness, embedded',
    vendor: 'Anthropic',
    description:
      'Runs the Claude Code agent loop through @anthropic-ai/claude-agent-sdk with the full built-in tool set, hooks, MCP, and file checkpointing. Uses your Claude Code login (system CLI), an Anthropic API key, or the Anthropic-format catalog of a configured provider — OpenRouter and DeepSeek publish one, and any vendor can be added as an Anthropic-compatible provider.',
    docsUrl: 'https://code.claude.com/docs/en/agent-sdk/typescript',
    chartSlot: 1,
    instructions: 'claude',
    binary: 'claude',
    installId: 'claude',
    loginId: 'claude',
    capabilities: {
      streaming: true,
      approvals: true,
      steer: true,
      queue: true,
      interrupt: true,
      liveModelSwitch: true,
      effort: true,
      // Claude Code's own scale: it has no `minimal`.
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      images: true,
      dropsUnsupportedImages: false,
      resume: true,
      fork: true,
      plan: true,
      costReporting: true,
      // The claude_code preset with `append`, so Claude Code's own prompt stays underneath.
      systemPrompt: true,
      mcp: 'inject',
      slashCommands: 'listed',
      permissionModes: ['ask', 'accept-edits', 'plan', 'auto', 'full-auto'],
      modelSource: 'harness',
      fastMode: true,
      sharedSkills: true
    }
  },
  codex: {
    id: 'codex',
    name: 'Codex (app-server)',
    short: 'Codex',
    tagline: 'Same engine as the Codex desktop app',
    vendor: 'OpenAI',
    description:
      'Drives the Codex CLI through its JSON-RPC app-server: interactive command and file-change approvals, steering, sandbox policies, reasoning effort, thread resume, and any OpenAI-compatible model provider configured for Codex.',
    docsUrl: 'https://developers.openai.com/codex',
    chartSlot: 2,
    instructions: 'codex',
    binary: 'codex',
    installId: 'codex',
    loginId: 'codex',
    capabilities: {
      streaming: true,
      approvals: true,
      steer: true,
      queue: true,
      interrupt: true,
      liveModelSwitch: true,
      effort: true,
      images: true,
      dropsUnsupportedImages: false,
      resume: true,
      fork: true,
      plan: true,
      costReporting: false,
      // The app-server owns the thread's instructions; priming goes through the first message.
      systemPrompt: false,
      mcp: 'inject',
      // Codex's skills (`skills/list`); a picked `/name` goes out as `$name` (main/harness/codex-skills.ts).
      slashCommands: 'listed',
      permissionModes: ['ask', 'accept-edits', 'plan', 'auto', 'full-auto'],
      modelSource: 'harness',
      fastMode: true,
      sharedSkills: true
    }
  },
  'codex-exec': {
    id: 'codex-exec',
    name: 'Codex (exec SDK)',
    short: 'Codex·exec',
    tagline: 'Non-interactive Codex runs',
    vendor: 'OpenAI',
    description:
      'Uses @openai/codex-sdk (codex exec). No interactive approvals: safety comes from the sandbox mode. Good for fire-and-forget tasks.',
    docsUrl: 'https://github.com/openai/codex/tree/main/sdk/typescript',
    chartSlot: 3,
    instructions: 'codex',
    binary: 'codex',
    installId: 'codex',
    loginId: 'codex',
    capabilities: {
      streaming: true,
      approvals: false,
      steer: false,
      queue: true,
      interrupt: true,
      liveModelSwitch: false,
      effort: true,
      images: true,
      dropsUnsupportedImages: false,
      resume: true,
      fork: false,
      plan: false,
      costReporting: false,
      systemPrompt: false,
      mcp: 'inject',
      // Skills as for app-server, listed by a one-shot app-server and sent as `$name` text.
      slashCommands: 'listed',
      permissionModes: ['plan', 'auto', 'full-auto'],
      permissionModeNotes: { auto: 'Closest match: sandboxed by Codex. It cannot ask, so a dangerous command that stays inside the sandbox runs without asking.' },
      modelSource: 'harness',
      fastMode: true,
      sharedSkills: true,
      mergeByReply: true
    }
  },
  cursor: {
    id: 'cursor',
    name: 'Cursor',
    tagline: 'The Cursor agent, embedded',
    vendor: 'Cursor / Anysphere',
    description:
      "Runs the Cursor agent loop through @cursor/sdk on your Cursor plan. Codebase indexing, MCP, skills and rules all apply. No interactive approvals: safety comes from Cursor's sandbox and Plan mode (a read-only tool allowlist).",
    docsUrl: 'https://cursor.com/docs/api/sdk/typescript',
    chartSlot: 4,
    instructions: 'cursor',
    loginId: 'cursor',
    capabilities: {
      streaming: true,
      approvals: false,
      steer: true,
      queue: true,
      interrupt: true,
      liveModelSwitch: true,
      effort: false,
      images: true,
      dropsUnsupportedImages: false,
      resume: true,
      fork: false,
      plan: true,
      costReporting: false,
      systemPrompt: false,
      mcp: 'inject',
      // @cursor/sdk exposes no command or skill listing; the text is handed to Cursor unchanged.
      slashCommands: 'typed',
      permissionModes: ['plan', 'auto', 'full-auto'],
      permissionModeNotes: { auto: 'Closest match: sandboxed by Cursor. It cannot ask, so a dangerous command that stays inside the sandbox runs without asking.' },
      modelSource: 'harness',
      partialSpend: true,
      mergeByReply: true
    }
  },
  freehand: {
    id: 'freehand',
    name: 'FreeHand',
    tagline: 'Microsoft’s Bash-based coding agent',
    vendor: 'Microsoft',
    description: 'Runs FreeHand in an isolated Python environment (WSL2 on Windows). Sign in with ChatGPT or use an API key. Ask reviews each Bash command, including skill reads and MCP calls. Approved commands are not sandboxed.',
    docsUrl: 'https://github.com/microsoft/FreeHand',
    chartSlot: 7,
    instructions: 'acp',
    installId: 'freehand',
    loginId: 'freehand',
    capabilities: {
      streaming: true, approvals: true, steer: false, queue: true, interrupt: true,
      liveModelSwitch: false, effort: true, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      images: true, dropsUnsupportedImages: false,
      resume: true, fork: false, plan: true, costReporting: false, systemPrompt: false,
      mcp: 'client', slashCommands: 'listed', modelSource: 'harness',
      permissionModes: ['plan', 'ask', 'full-auto'],
      permissionModeNotes: {
        plan: 'Chat only. Blocking Bash also blocks file reads and MCP calls.',
        ask: 'Approve each Bash command, including reads and MCP calls. Commands run without a sandbox.'
      },
      sharedSkills: true,
      partialSpend: true
    }
  },
  'vocs-harness': {
    id: 'vocs-harness',
    name: 'Vocs Harness',
    tagline: 'A small, fast coding agent in Rust',
    vendor: 'Vocs',
    description: 'Runs the vh coding agent. Works with Anthropic, OpenAI, Gemini, OpenRouter, DeepSeek and other API keys, or local models. Bash commands aren’t sandboxed.',
    docsUrl: 'https://github.com/vocsong/vocs-harness',
    chartSlot: 8,
    instructions: 'acp',
    binary: 'vh',
    capabilities: {
      streaming: true, approvals: true, steer: false, queue: true, interrupt: true,
      liveModelSwitch: true, effort: true, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      // vh leaves images out for a model that can't see them, and says so.
      images: true, dropsUnsupportedImages: true,
      // vh keeps no price for some models, so its spend is what was recorded (partialSpend).
      resume: true, fork: false, plan: true, costReporting: false,
      // `--append-system-prompt`. A first-message preamble would also hide its slash commands.
      systemPrompt: true,
      mcp: 'inject', slashCommands: 'listed', modelSource: 'harness',
      permissionModes: ['ask', 'accept-edits', 'plan', 'auto', 'full-auto'],
      permissionModeNotes: {
        plan: 'Closest match: vh still runs commands it recognises as read-only in the project.',
        ask: 'Closest match: vh runs commands it recognises as read-only, and anything your own vh rules, hooks or agent files allow, without asking.',
        'accept-edits': 'Closest match: vh runs commands it recognises as read-only, and anything your own vh rules, hooks or agent files allow, without asking.',
        auto: 'Closest match: anything your own vh rules or hooks allow runs without asking, even a dangerous command. A command vh can’t check, such as a loop, still asks.'
      },
      sharedSkills: true,
      partialSpend: true
    }
  },
  antigravity: {
    id: 'antigravity',
    name: 'Google Antigravity',
    short: 'Antigravity',
    tagline: 'Gemini through your Google account',
    vendor: 'Google',
    description: 'Runs Google’s Antigravity CLI using its saved Google sign-in. Gemini models and reasoning options come from your account once the session starts.',
    docsUrl: 'https://antigravity.google/docs/cli/acp/',
    chartSlot: 6,
    instructions: 'acp',
    binary: 'agy',
    loginId: 'antigravity',
    capabilities: {
      streaming: true,
      approvals: true,
      steer: false,
      queue: true,
      interrupt: true,
      liveModelSwitch: true,
      effort: true,
      images: true,
      dropsUnsupportedImages: false,
      resume: true,
      fork: false,
      plan: true,
      costReporting: false,
      systemPrompt: false,
      mcp: 'inject',
      slashCommands: 'listed',
      permissionModes: ['ask', 'accept-edits', 'plan', 'auto', 'full-auto'],
      modelSource: 'acp-config',
      sharedSkills: true
    }
  },
  acp: {
    id: 'acp',
    name: 'ACP agent (DeepSeek Harness, ...)',
    short: 'ACP',
    tagline: 'Any Agent Client Protocol agent',
    vendor: 'DeepSeek / Zed ecosystem',
    description:
      "Speaks the Agent Client Protocol over stdio. Presets include DeepSeek Harness (dsh --profile acp), Claude Agent ACP, Codex ACP, Pi ACP, and Gemini CLI. Model and reasoning effort come from the agent's advertised config options.",
    docsUrl: 'https://agentclientprotocol.com',
    chartSlot: 9,
    instructions: 'acp',
    binary: 'dsh',
    installId: 'dsh',
    capabilities: {
      streaming: true,
      approvals: true,
      steer: false,
      queue: true,
      interrupt: true,
      liveModelSwitch: true,
      effort: true,
      images: true,
      dropsUnsupportedImages: false,
      resume: true,
      fork: false,
      plan: true,
      costReporting: false,
      systemPrompt: false,
      mcp: 'inject',
      slashCommands: 'listed',
      permissionModes: ['ask', 'accept-edits', 'plan', 'auto', 'full-auto'],
      permissionModeNotes: {
        ask: 'Closest match: Vocs Code only sees the tool calls the agent asks about.',
        'accept-edits': 'Closest match: Vocs Code only sees the tool calls the agent asks about.',
        auto: 'Closest match: Vocs Code only sees the tool calls the agent asks about.'
      },
      modelSource: 'acp-config'
    }
  },
  /** Kept for history and saved restrictions, never in a launch list. */
  native: {
    id: 'native', name: 'Native loop', short: 'Native', tagline: 'Retired', vendor: 'Vocs Code', description: NATIVE_RETIRED,
    chartSlot: 10, instructions: 'native',
    capabilities: {
      streaming: false, approvals: false, steer: false, queue: false, interrupt: false,
      liveModelSwitch: false, effort: false, images: false, dropsUnsupportedImages: false,
      resume: false, fork: false, plan: false, costReporting: false, systemPrompt: false,
      mcp: 'none', slashCommands: 'none', permissionModes: ['plan'], modelSource: 'providers',
      // Judged by its model, as when it ran, so an old session's Fast mode text still reads the same.
      fastMode: true
    }
  }
};

/** The harnesses a session can run on. */
export const HARNESSES: HarnessDescriptor[] = Object.values(HARNESS_BY_ID).filter((h) => h.id !== 'native');

export function assertRunnableHarness(id: HarnessId): void {
  if (id === 'native') throw new Error(NATIVE_RETIRED);
  if (!Object.hasOwn(HARNESS_BY_ID, id)) throw new Error('Unknown harness');
}

export const PERMISSION_MODE_LABELS: Record<PermissionMode, { label: string; short: string; description: string }> = {
  ask: {
    label: 'Ask before acting',
    short: 'Ask',
    description: 'Approve file changes, commands and MCP tools before they run.'
  },
  'accept-edits': {
    label: 'Accept edits',
    short: 'Edits',
    description: 'File edits in the project apply automatically; commands and MCP tools still ask.'
  },
  plan: {
    label: 'Plan mode',
    short: 'Plan',
    description: 'Read-only exploration and planning. Nothing is changed.'
  },
  auto: {
    label: 'Auto',
    short: 'Auto',
    description: 'Edits, commands and MCP tools run; dangerous commands and anything outside the project ask.'
  },
  'full-auto': {
    label: 'Full access',
    short: 'Full',
    description: 'Nothing asks. Use only in a disposable environment.'
  }
};

/** What a tier means on this harness: the tier's description, or the harness's note where it can only approximate it. */
export function permissionModeHint(harness: HarnessId, mode: PermissionMode): string {
  return HARNESS_BY_ID[harness].capabilities.permissionModeNotes?.[mode] ?? PERMISSION_MODE_LABELS[mode].description;
}

/** The Vocs Code permission tiers from most to least restrictive. */
export const PERMISSION_TIER_ORDER: readonly PermissionMode[] = ['plan', 'ask', 'accept-edits', 'auto', 'full-auto'];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_TIER_ORDER as readonly string[]).includes(value);
}

/**
 * The tier a harness actually runs for a requested one: the request itself when the harness offers
 * it, otherwise the closest offered tier that is stricter — never a looser one. Cursor and Codex
 * exec cannot ask, so Ask and Accept edits become Plan there rather than running unprompted.
 */
export function closestPermissionMode(harness: HarnessId, mode: PermissionMode): PermissionMode {
  const offered = HARNESS_BY_ID[harness].capabilities.permissionModes;
  if (offered.includes(mode)) return mode;
  for (let i = PERMISSION_TIER_ORDER.indexOf(mode) - 1; i >= 0; i--) {
    const tier = PERMISSION_TIER_ORDER[i];
    if (tier && offered.includes(tier)) return tier;
  }
  return 'plan';
}

/** Throws unless the harness offers the tier; for explicit user or controller choices. */
export function assertPermissionModeOffered(harness: HarnessId, mode: unknown): asserts mode is PermissionMode {
  const descriptor = HARNESS_BY_ID[harness];
  if (!isPermissionMode(mode) || !descriptor.capabilities.permissionModes.includes(mode)) {
    const offered = descriptor.capabilities.permissionModes.map((m) => PERMISSION_MODE_LABELS[m].label).join(', ');
    throw new Error(`${descriptor.name} does not offer that permission mode. Choose one of: ${offered}.`);
  }
}

export const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** Harnesses advertise levels beyond ours (Codex has `ultra`/`persistent`); only known levels may enter the app's effort state. */
export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/**
 * The reasoning efforts to offer for a model: the levels it lists, none when it lists none (`[]`:
 * the model takes no effort, so the controls are disabled), and, while its support is unknown,
 * every level its harness takes.
 */
export function effortOptionsFor(harness: HarnessDescriptor, model: Pick<ModelInfo, 'supportedEfforts'> | undefined): readonly EffortLevel[] {
  return model?.supportedEfforts ?? harness.capabilities.effortLevels ?? EFFORT_LEVELS;
}

/**
 * Autocomplete keeps array order and Tab takes the first prefix match, so a new command goes after
 * every existing command it shares a prefix with: `/m` + Tab must stay `/model`.
 */
export const SLASH_COMMANDS: { name: string; description: string; args?: string }[] = [
  { name: 'help', description: 'Show available commands and shortcuts' },
  { name: 'housekeep', description: 'Review old sessions for safe batch archiving', args: '[days|sessions|settings]' },
  { name: 'doctor', description: 'Check harness runtimes, sign-in state and provider keys' },
  { name: 'model', description: 'Switch model for this session', args: '<provider/model>' },
  { name: 'mode', description: 'Change permission mode', args: 'ask|accept-edits|plan|auto|full-auto' },
  { name: 'effort', description: 'Change reasoning effort', args: 'low|medium|high|xhigh|max' },
  {
    name: 'goal',
    description: 'Set, show, pause, resume, clear or complete the session goal',
    args: '[objective|status|pause|resume|clear|complete]'
  },
  { name: 'diff', description: 'Open the Changes panel' },
  { name: 'mcp', description: 'Open the MCP panel for this repo' },
  { name: 'usage', description: 'Open the Usage panel for this session' },
  { name: 'cost', description: 'Show token usage and cost for this session' },
  { name: 'compact', description: 'Ask the harness to compact its context (where supported)' },
  { name: 'clear', description: 'Clear the visible transcript (keeps harness state)' },
  { name: 'rename', description: 'Rename this session', args: '<title>' },
  { name: 'export', description: 'Export transcript as Markdown' },
  { name: 'open', description: 'Open the project in your editor or file manager', args: 'editor|folder|terminal' },
  { name: 'worktree', description: 'Show worktree information for this session' },
  { name: 'pr', description: 'Push this branch and open a GitHub PR into a base branch (needs gh)', args: '<branch>' },
  { name: 'merge', description: 'Merge the open PR for this branch (needs gh)', args: '<branch>' },
  { name: 'stop', description: 'Interrupt the current turn' },
  { name: 'skill', description: 'Use a reviewed Shared skill in this desktop session', args: '<name> [task]' }
];
