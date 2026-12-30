/** Streaming token accounting, catalog cost repricing for unknown models, and turn usage settlement for Claude Code. */
import type { ModelUsage } from '@anthropic-ai/claude-agent-sdk';
import type { ProviderConfig, SessionEvent, UsageTotals } from '../../shared/types';
import { estimateCostUsd, findContextWindow, findPricing, modelsForProvider } from '../models/static-models';
import { TurnUsageTracker } from '../util/turn-usage';
import { UsageReporter } from '../util/usage-reporter';
import { isRealModel } from './claude-subagents';

function finiteCounter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function counterDelta(previous: number, current: number): number {
  return current >= previous ? current - previous : current;
}

/** Strips Claude's trailing `[1m]`-style context marker so wire ids match alias/variant keys. */
function stripContextMarker(model: string): string {
  return model.replace(/\[\d+m\]$/i, '');
}

/** Matches a `modelUsage` entry key (or its canonical model) against the session's main-loop model. */
function matchesMainModel(candidateKey: string, canonicalModel: string | undefined, target: string): boolean {
  if (candidateKey === target) return true;
  if (canonicalModel && canonicalModel === target) return true;
  const candidateBase = stripContextMarker(candidateKey);
  const targetBase = stripContextMarker(target);
  if (candidateBase === targetBase) return true;
  if (canonicalModel && stripContextMarker(canonicalModel) === targetBase) return true;
  const bareCandidate = candidateBase.split('/').pop() ?? candidateBase;
  const bareTarget = targetBase.split('/').pop() ?? targetBase;
  return bareCandidate === bareTarget;
}

export class ClaudeUsageTracker {
  private readonly usage: TurnUsageTracker;
  private readonly reporter: UsageReporter;
  /** Output usage is cumulative within the current Anthropic streaming response. */
  private streamOutputTokens = 0;
  private streamReasoningTokens = 0;
  private streamInputReported = false;
  /** Model reported by the current streaming request, for message_delta fallback context resolution. */
  private streamModel: string | undefined;
  /** Latest non-synthetic model observed on the main loop, so subagent entries in modelUsage never override contextWindow. */
  private lastMainModel: string | undefined;
  /** True once a per-request main-loop context sample has been recorded for the active turn. */
  private turnObservedRequestContext = false;

  constructor(
    initialUsage: UsageTotals,
    private readonly deps: {
      emit: (event: SessionEvent) => void;
      providerId: () => string | undefined;
      activeModel: () => string | undefined;
      providers: () => ProviderConfig[];
    }
  ) {
    this.usage = new TurnUsageTracker(initialUsage);
    this.reporter = new UsageReporter(deps.emit);
  }

  beginProcess(): void {
    this.usage.beginProcess();
  }

  beginTurn(): void {
    this.usage.beginTurn();
    this.turnObservedRequestContext = false;
  }

  /**
   * Resolves a model's context window from the active provider's cached catalog and bundled tables.
   * When the wire model omits a `[1m]` suffix that `activeModel()` carries for the same base model,
   * prefer the active model so a 1M variant is not downgraded to a 200k fallback.
   */
  private resolveContextWindow(model: string | undefined): number | undefined {
    const providerId = this.deps.providerId();
    const provider = providerId ?? 'anthropic';
    const models = modelsForProvider(this.deps.providers() ?? [], providerId);
    const active = this.deps.activeModel();
    const lookupModel =
      model && active && stripContextMarker(active) === stripContextMarker(model) && active.length > model.length
        ? active
        : model ?? active;
    if (!lookupModel) return undefined;
    return findContextWindow(provider, lookupModel, models);
  }

  reportStreamUsage(ev: {
    type: string;
    message?: { model?: string; usage?: Record<string, unknown> };
    usage?: Record<string, unknown>;
  }): void {
    if (ev.type === 'message_start') {
      this.streamOutputTokens = 0;
      this.streamReasoningTokens = 0;
      this.streamInputReported = false;
      this.streamModel = isRealModel(ev.message?.model) ? ev.message.model : undefined;
      if (this.streamModel) this.lastMainModel = this.streamModel;
      const usage = ev.message?.usage;
      if (!usage) return;
      this.usage.observe([usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens]);
      const input = finiteCounter(usage.input_tokens);
      const cacheRead = finiteCounter(usage.cache_read_input_tokens);
      const cacheWrite = finiteCounter(usage.cache_creation_input_tokens);
      const output = finiteCounter(usage.output_tokens);
      const sample: Partial<UsageTotals> = {
        ...(input !== undefined ? { inputTokens: input } : {}),
        ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
        ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
        ...(output !== undefined ? { outputTokens: output } : {})
      };
      this.streamInputReported = input !== undefined || cacheRead !== undefined || cacheWrite !== undefined;
      this.streamOutputTokens = output ?? 0;
      if (Object.keys(sample).length === 0) return;
      this.usage.addUsage(sample);
      const contextTokens = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
      const contextWindow = this.resolveContextWindow(this.streamModel);
      if (contextTokens > 0) this.turnObservedRequestContext = true;
      if (contextTokens > 0 || contextWindow) {
        this.usage.setCumulative({
          ...(contextTokens > 0 ? { contextTokens } : {}),
          ...(contextWindow ? { contextWindow } : {})
        });
      }
      this.reporter.report(this.usage.snapshot());
      return;
    }
    if (ev.type !== 'message_delta' || !ev.usage) return;
    const usage = ev.usage;
    const output = finiteCounter(usage.output_tokens);
    const details = usage.output_tokens_details;
    const reasoning = details && typeof details === 'object' && !Array.isArray(details) ? finiteCounter((details as Record<string, unknown>).thinking_tokens) : undefined;
    this.usage.observe([usage.input_tokens, usage.output_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens, reasoning]);
    const sample: Partial<UsageTotals> = {};
    if (output !== undefined) {
      sample.outputTokens = counterDelta(this.streamOutputTokens, output);
      this.streamOutputTokens = output;
    }
    if (reasoning !== undefined) {
      sample.reasoningTokens = counterDelta(this.streamReasoningTokens, reasoning);
      this.streamReasoningTokens = reasoning;
    }
    // Newer Anthropic-compatible endpoints may send input counters only on message_delta.
    // Prefer message_start when both are present so one request is never counted twice.
    let deltaContextTokens: number | undefined;
    if (!this.streamInputReported) {
      const input = finiteCounter(usage.input_tokens);
      const cacheRead = finiteCounter(usage.cache_read_input_tokens);
      const cacheWrite = finiteCounter(usage.cache_creation_input_tokens);
      if (input !== undefined) sample.inputTokens = input;
      if (cacheRead !== undefined) sample.cacheReadTokens = cacheRead;
      if (cacheWrite !== undefined) sample.cacheWriteTokens = cacheWrite;
      this.streamInputReported = input !== undefined || cacheRead !== undefined || cacheWrite !== undefined;
      if (this.streamInputReported) {
        const prompt = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
        if (prompt > 0) {
          deltaContextTokens = prompt;
          this.turnObservedRequestContext = true;
        }
      }
    }
    if (deltaContextTokens !== undefined) {
      const contextWindow = this.resolveContextWindow(this.streamModel);
      this.usage.setCumulative({
        contextTokens: deltaContextTokens,
        ...(contextWindow ? { contextWindow } : {})
      });
    }
    if (deltaContextTokens !== undefined || Object.values(sample).some((value) => typeof value === 'number' && value > 0)) {
      this.usage.addUsage(sample);
      this.reporter.report(this.usage.snapshot());
    }
  }

  /**
   * Observes a main-loop assistant message's single-request prompt usage as a fallback when partial
   * stream events did not deliver it (without adding to session totals, which stream/result own).
   */
  reportAssistantContext(message: {
    model?: string;
    usage?: { input_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown } | null;
  }): void {
    if (!isRealModel(message.model)) return;
    this.lastMainModel = message.model;
    const u = message.usage;
    if (!u) return;
    const input = finiteCounter(u.input_tokens);
    const cacheRead = finiteCounter(u.cache_read_input_tokens);
    const cacheWrite = finiteCounter(u.cache_creation_input_tokens);
    if (input === undefined && cacheRead === undefined && cacheWrite === undefined) return;
    const contextTokens = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    const contextWindow = this.resolveContextWindow(message.model);
    if (contextTokens > 0) this.turnObservedRequestContext = true;
    if (contextTokens > 0 || contextWindow) {
      this.usage.setCumulative({
        ...(contextTokens > 0 ? { contextTokens } : {}),
        ...(contextWindow ? { contextWindow } : {})
      });
      this.reporter.report(this.usage.snapshot());
    }
  }

  /** Updates context occupancy immediately after Claude compacts the conversation. */
  reportCompaction(postTokens: unknown): void {
    const tokens = finiteCounter(postTokens);
    if (tokens === undefined) return;
    this.turnObservedRequestContext = true;
    this.usage.setCumulative({ contextTokens: tokens });
    this.reporter.report(this.usage.snapshot());
    this.reporter.flush();
  }

  /** Refreshes the context window limit when the user switches models on a session with active context. */
  reportModelSwitch(model: string): void {
    this.lastMainModel = model;
    const current = this.usage.snapshot();
    if (!(current.contextTokens && current.contextTokens > 0)) return;
    const contextWindow = this.resolveContextWindow(model);
    if (!contextWindow || contextWindow === current.contextWindow) return;
    this.usage.setCumulative({ contextWindow });
    this.reporter.report(this.usage.snapshot());
    this.reporter.flush();
  }

  settleResult(msg: {
    modelUsage?: Record<string, ModelUsage>;
    total_cost_usd?: number;
    num_turns?: number;
    usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  }): { usage: Partial<UsageTotals> | undefined; turnCost: number; coverage: TurnUsageTracker['coverage'] } {
    let usage: Partial<UsageTotals> | undefined;
    const mu = msg.modelUsage;
    const cumulative = mu && Object.keys(mu).length > 0 ? this.modelUsageTotals(mu) : undefined;
    // Cost is settled in one step: the CLI's `total_cost_usd` is the same figure modelUsage breaks
    // down, and reporting the guess first would seed the tracker with exactly the value the catalog
    // override replaces — its counters only move up, so the higher number would stick.
    const costUsd = cumulative ? cumulative.costUsd : typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : undefined;
    this.usage.observe(cumulative ? [cumulative.inputTokens, cumulative.outputTokens, cumulative.cacheReadTokens, cumulative.cacheWriteTokens] : [], costUsd);
    if (costUsd !== undefined) this.usage.setCumulative({ costUsd });
    if (cumulative) {
      // `result.usage` is the sum across every API call in the main loop during this user turn
      // (a 25-tool turn sums 25× the context size). Only fall back to it when no per-request sample
      // arrived AND the turn ran a single model call (`num_turns === 1`).
      let fallbackContextTokens: number | undefined;
      if (!this.turnObservedRequestContext && msg.num_turns === 1 && msg.usage) {
        const u = msg.usage;
        const prompt = (finiteCounter(u.input_tokens) ?? 0) + (finiteCounter(u.cache_read_input_tokens) ?? 0) + (finiteCounter(u.cache_creation_input_tokens) ?? 0);
        if (prompt > 0) fallbackContextTokens = prompt;
      }
      this.usage.setCumulative({
        inputTokens: cumulative.inputTokens,
        outputTokens: cumulative.outputTokens,
        cacheReadTokens: cumulative.cacheReadTokens,
        cacheWriteTokens: cumulative.cacheWriteTokens,
        ...(cumulative.contextWindow ? { contextWindow: cumulative.contextWindow } : {}),
        ...(fallbackContextTokens !== undefined ? { contextTokens: fallbackContextTokens } : {})
      });
    }
    this.turnObservedRequestContext = false;
    // Finish even when the SDK omitted modelUsage: total_cost_usd is still useful, and the
    // tracker must close its baseline so the next streamed turn starts cleanly.
    const trackerTurn = this.usage.finishTurn();
    const turnUsage = trackerTurn.usage;
    if (cumulative) usage = turnUsage ? { inputTokens: turnUsage.inputTokens, outputTokens: turnUsage.outputTokens, cacheReadTokens: turnUsage.cacheReadTokens, cacheWriteTokens: turnUsage.cacheWriteTokens } : undefined;
    this.reporter.report(trackerTurn.totals);
    this.reporter.flush();
    return { usage, turnCost: turnUsage?.costUsd ?? 0, coverage: this.usage.coverage };
  }

  settleInterrupted(): { usage: Partial<UsageTotals> | undefined; costUsd: number; coverage: TurnUsageTracker['coverage'] } {
    this.turnObservedRequestContext = false;
    const trackerTurn = this.usage.finishTurn();
    this.reporter.report(trackerTurn.totals);
    this.reporter.flush();
    const u = trackerTurn.usage;
    return {
      coverage: this.usage.coverage,
      costUsd: u?.costUsd ?? 0,
      usage: u ? { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, cacheWriteTokens: u.cacheWriteTokens } : undefined
    };
  }

  close(): void {
    this.reporter.close();
  }

  /**
   * Sums the cumulative per-model counters the CLI reports, re-deriving the cost of every model it
   * could not price itself. Claude Code flags them `costBasis: 'unknown'` and charges its default
   * model's rate — $5/$25/$0.50 per Mtok for a model it has no row for — which overstates a cheap
   * third-party model by two orders of magnitude (a DeepSeek V4.1 Flash session at $203 instead of
   * the catalog's $2.38). List and managed rates are the CLI's own and are kept as reported.
   */
  private modelUsageTotals(mu: Record<string, ModelUsage>): UsageTotals {
    const totals: UsageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0 };
    const entries = Object.entries(mu);
    for (const [model, v] of entries) {
      totals.inputTokens += v.inputTokens;
      totals.outputTokens += v.outputTokens;
      totals.cacheReadTokens += v.cacheReadInputTokens;
      totals.cacheWriteTokens += v.cacheCreationInputTokens;
      totals.costUsd += (v.costBasis === 'unknown' ? this.catalogCostUsd(model, v) : undefined) ?? v.costUSD;
    }
    const contextWindow = this.mainModelContextWindow(entries);
    if (contextWindow) totals.contextWindow = contextWindow;
    return totals;
  }

  /**
   * Picks the context window of the main-loop model from `modelUsage`. Taking the last key blindly
   * lets a secondary/subagent model (such as a 200k Haiku call) overwrite a 1M Opus/Sonnet window.
   */
  private mainModelContextWindow(entries: [string, ModelUsage][]): number | undefined {
    const withWindow = entries
      .map(([model, v]) => ({ model, canonicalModel: v.canonicalModel, contextWindow: positiveFinite(v.contextWindow) }))
      .filter((entry): entry is { model: string; canonicalModel: string | undefined; contextWindow: number } => entry.contextWindow !== undefined);
    if (withWindow.length === 0) return undefined;
    if (withWindow.length === 1) return withWindow[0].contextWindow;
    const targets = [this.deps.activeModel(), this.lastMainModel].filter((m): m is string => isRealModel(m));
    for (const target of targets) {
      const exact = withWindow.find((entry) => entry.model === target);
      if (exact) return exact.contextWindow;
      const matched = withWindow.find((entry) => matchesMainModel(entry.model, entry.canonicalModel, target));
      if (matched) return matched.contextWindow;
    }
    return undefined;
  }

  /** What this app's catalog says a model costs; undefined when it has no row, leaving the CLI's number. */
  private catalogCostUsd(model: string, v: ModelUsage): number | undefined {
    const providerId = this.deps.providerId();
    const provider = providerId ?? 'anthropic';
    // The gateway's own cached list first: a vendor-named id like OpenRouter's `z-ai/glm-5.3-flash`
    // exists only there, so without it a model this app can price perfectly well falls back to the
    // CLI's default rate — the exact overstatement this method exists to undo.
    const models = modelsForProvider(this.deps.providers() ?? [], providerId);
    const pricing = findPricing(provider, model, models) ?? (v.canonicalModel ? findPricing(provider, v.canonicalModel, models) : undefined);
    if (!pricing) return undefined;
    return estimateCostUsd(pricing, {
      inputTokens: v.inputTokens,
      outputTokens: v.outputTokens,
      cacheReadTokens: v.cacheReadInputTokens,
      cacheWriteTokens: v.cacheCreationInputTokens
    });
  }
}
