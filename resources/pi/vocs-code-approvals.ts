/**
 * Vocs Code approvals extension for pi (loaded with `pi -e <this file>`).
 *
 * pi has no built-in permission prompts, so this extension gates mutating tools
 * (bash, powershell, edit, write) and every MCP tool the vocs-code-mcp bridge registers
 * (`mcp__*`, except the app's own built-in read-only tools) according to the Vocs Code
 * permission mode and asks the host through
 * the RPC extension-UI channel. The `select` title carries a JSON payload prefixed
 * with VCODE_APPROVAL:: which the desktop app renders as an approval card.
 *
 * The decision itself lives in `subagent-gate.ts` so subagent child sessions enforce exactly the
 * same rules; this file only owns the parent's prompting and its session-scoped grants.
 *
 * A dangerous command always prompts below full access, even after "Allow for session".
 *
 * A review (`VOCS_CODE_REVIEW`) has its own gate in `review-gate.ts`. Neither the permission mode nor a
 * grant plays any part in it, and nobody is asked.
 */

import {
  APPROVAL_MARKER,
  APPROVAL_OPTIONS,
  BLOCK_MARKER,
  DECLINED_REASON,
  DANGEROUS,
  GRANT_EVENT,
  type Mode,
  decideToolCall,
  readModeFile,
  readModeFromEnv,
  trimInput,
  type ApprovalChoice
} from './subagent-gate';
import { resolve } from 'node:path';
import { extraOf, PiCopyGate, REVIEW_CALL_MARKER, reviewFromEnv } from './review-gate';
import { mcpReadOnlyToolNames } from './vocs-code-mcp';

// The dangerous-command list is shared with the child gate; re-exported because the offline test
// asserts it stays verbatim-identical to src/main/harness/types.ts.
export { DANGEROUS };

type ToolCallEventLike = {
  type: 'tool_call';
  toolName: string;
  toolCallId?: string;
  input: Record<string, unknown>;
};

interface UiLike {
  select(title: string, options: readonly string[], opts?: Record<string, unknown>): Promise<string | undefined>;
  notify(message: string, type?: string): void;
}

interface CtxLike {
  ui?: UiLike;
  hasUI?: boolean;
  cwd?: string;
}

interface EventsLike {
  on(channel: string, handler: (payload: unknown) => void): void;
  emit(channel: string, payload: unknown): void;
}

interface PiLike {
  on(event: string, handler: (event: ToolCallEventLike, ctx: CtxLike) => unknown): void;
  getActiveTools?(): string[];
  getAllTools?(): { name: string; sourceInfo?: { source?: string } }[];
  getCommands?(): { name: string; source?: string }[];
  events?: EventsLike;
}

interface ProviderRequestEventLike {
  payload?: { reasoning?: { effort?: string } } & Record<string, unknown>;
}

interface EffortCtxLike {
  model?: { provider?: string; id?: string };
}

interface EffortChoice {
  provider?: string;
  model?: string;
  effort?: string;
}

export default function vocsCodeApprovals(pi: PiLike): void {
  installEffortOverride(pi);
  if (process.env.VOCS_CODE_COMPUTE !== undefined) return installCompute(pi);
  const review = reviewFromEnv();
  if (review) return installReview(pi, review);
  let mode: Mode = readModeFromEnv();
  const sessionAllowed = new Set<string>();
  const modeFile = process.env.VOCS_CODE_MODE_FILE;

  // "Allow for session" is one decision, so parent and child gates share it over the extension
  // event bus. Purely capability-passing: a grant is only ever added, never assumed.
  pi.events?.on(GRANT_EVENT, (payload) => {
    const tool = (payload as { tool?: unknown } | null)?.tool;
    if (typeof tool === 'string' && tool) sessionAllowed.add(tool);
  });

  const readiness = (ctx: CtxLike, ready: boolean) => {
    ctx.ui?.notify('VCODE_PI_READY::' + JSON.stringify({
      version: 1, nonce: process.env.VOCS_CODE_PI_NONCE, capability: 'approvals', ready,
    }), 'info');
  };
  pi.on('session_start', (_event, ctx) => readiness(ctx, true));
  pi.on('session_shutdown', (_event, ctx) => readiness(ctx, false));

  const refreshMode = async () => {
    const next = await readModeFile(modeFile);
    if (modeFile && next === mode) return;
    if (next !== mode) sessionAllowed.clear(); // grants do not survive a mode change
    mode = next;
  };

  pi.on('tool_call', async (event, ctx) => {
    await refreshMode();
    const tool = event.toolName;
    const decline = (reason: string) => {
      if (event.toolCallId && ctx.ui?.notify) {
        ctx.ui.notify(BLOCK_MARKER + JSON.stringify({ toolCallId: event.toolCallId, toolName: tool }), 'info');
      }
      return { block: true, reason };
    };
    const decision = await decideToolCall({ tool, input: event.input, cwd: ctx.cwd, mode, sessionAllowed, readOnlyMcp: await mcpReadOnlyToolNames() });
    if (decision.action === 'allow') return undefined;
    if (decision.action === 'block') return decline(decision.reason);
    // No approval UI means we cannot ask: fail closed instead of letting a gated action run.
    if (!ctx.ui || typeof ctx.ui.select !== 'function') {
      return { block: true, reason: 'Vocs Code approval UI is unavailable; refusing to run this action.' };
    }
    const payload = JSON.stringify({ tool, toolCallId: event.toolCallId, input: trimInput(event.input), summary: decision.summary });
    const choice = (await ctx.ui.select(APPROVAL_MARKER + payload, APPROVAL_OPTIONS)) as ApprovalChoice | undefined;
    if (choice === 'Allow once') return undefined;
    if (choice === 'Allow for session') {
      sessionAllowed.add(tool);
      pi.events?.emit(GRANT_EVENT, { tool });
      return undefined;
    }
    return decline(DECLINED_REASON);
  });
}

/** Dedicated host-only mode. No review grants, mode files, session grants or shell tools.
 * Every invocation (reads included) waits for a fresh main-process authorization. */
function installCompute(pi: PiLike) {
  const root = process.env.VOCS_CODE_COMPUTE;
  const nonce = process.env.VOCS_CODE_PI_NONCE;
  const tools = ['read', 'edit', 'write'];
  let ready = false;
  pi.on('session_start', (_, ctx) => {
    ready = !!(root && nonce && ctx.hasUI && ctx.ui && pi.getActiveTools && pi.getAllTools && pi.getCommands &&
      !extraOf(tools, pi.getActiveTools(), pi.getAllTools(), pi.getCommands()));
    ctx.ui?.notify('VCODE_PI_READY::' + JSON.stringify({ version: 1, nonce, capability: 'compute', ready }), 'info');
  });
  pi.on('before_agent_start', () => ({ systemPrompt: 'Use read, edit and write only inside the linked worktree. Name files by relative path. Each change needs approval. No shell or external tools.' }));
  pi.on('tool_call', async (event, ctx) => {
    const deny = { block: true, reason: 'The host did not authorize this compute action.' };
    try {
      const { toolName: tool, toolCallId, input } = event;
      if (!ready || !root || !ctx.hasUI || !ctx.ui || !toolCallId || !tools.includes(tool) ||
          typeof input.path !== 'string' || !/^[\w./-]+$/.test(input.path) || input.path.startsWith('/') || input.path.split('/').includes('..')) return deny;
      // Pi can retry a missing read with an alternate spelling (including a space before AM/PM).
      // Keep the input unambiguous and require the host to verify the resolved file exists.
      input.path = resolve(root, input.path);
      const title = 'VCODE_COMPUTE::' + JSON.stringify({ nonce, tool, toolCallId, input });
      if (title.length > 50000 || await ctx.ui.select(title, ['Allow once', 'Deny']) !== 'Allow once') return deny;
      return undefined;
    } catch { return deny; }
  });
}

/** Only the reviewer's gate and prompt. The app sends nothing before `review` is reported ready. */
function installReview(pi: PiLike, { root, prompt }: { root: string; prompt: string }): void {
  const gate = new PiCopyGate(root);
  const tell = (ctx: CtxLike, marker: string, payload: Record<string, unknown>) => ctx.ui?.notify(marker + JSON.stringify({ version: 1, nonce: process.env.VOCS_CODE_PI_NONCE, ...payload }), 'info');
  pi.on('session_start', (_event, ctx) => {
    const extra = pi.getActiveTools && pi.getAllTools && pi.getCommands ? extraOf(gate.tools, pi.getActiveTools(), pi.getAllTools(), pi.getCommands()) : 'Pi can’t say what it loaded.';
    if (extra) tell(ctx, 'VCODE_PI_ERROR::', { capability: 'review', message: extra });
    else tell(ctx, 'VCODE_PI_READY::', { capability: 'review', ready: true });
  });
  // The whole prompt: whatever a profile, project or Pi itself would say is left out.
  pi.on('before_agent_start', () => ({ systemPrompt: prompt }));
  pi.on('tool_call', async (event, ctx) => {
    const answer = await gate.check(event.toolName, event.input ?? {}).catch(() => ({ allow: false as const, reason: 'The reviewer’s limits could not be checked.' }));
    if (!answer.allow) return { block: true, reason: answer.reason };
    // Pi runs the tool with this very object.
    for (const key of Object.keys(event.input)) delete event.input[key];
    Object.assign(event.input, answer.input);
    tell(ctx, REVIEW_CALL_MARKER, { toolCallId: event.toolCallId });
    return undefined;
  });
}

/**
 * Forward the host's reasoning effort to OpenRouter. pi clamps a level against the model's bundled
 * thinking map first, and that map can lag OpenRouter's live catalog, so the host writes the level
 * it wants here and this rewrites the provider payload for the matching model.
 */
function installEffortOverride(pi: PiLike): void {
  const file = process.env.VOCS_CODE_EFFORT_FILE;
  if (!file) return;
  // `before_provider_request` is newer than the tool_call event typed above; pi accepts any event name.
  const on = pi.on as unknown as (event: string, handler: (event: ProviderRequestEventLike, ctx: EffortCtxLike) => unknown) => void;
  on('before_provider_request', async (event, ctx) => {
    const reasoning = event.payload?.reasoning;
    const model = ctx.model;
    if (!reasoning || !model?.provider || !model.id) return undefined;
    let choice: EffortChoice | null = null;
    try {
      const fs = await import('node:fs/promises');
      choice = JSON.parse(await fs.readFile(file, 'utf8')) as EffortChoice | null;
    } catch {
      return undefined;
    }
    if (!choice?.effort || choice.provider !== model.provider || choice.model !== model.id) return undefined;
    return { ...event.payload, reasoning: { ...reasoning, effort: choice.effort } };
  });
}
