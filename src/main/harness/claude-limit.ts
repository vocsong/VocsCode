/** Why a Claude Code turn was refused, when a usage limit was the reason. */
import type { SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk';
import { isResetTime, readUsageLimit, type UsageLimit } from '../../shared/usage-limit';

const WINDOWS: Partial<Record<NonNullable<SDKRateLimitInfo['rateLimitType']>, Pick<UsageLimit, 'window' | 'model'>>> = {
  five_hour: { window: 'session' },
  seven_day: { window: 'weekly' },
  // Claude Code's own name for this one is "Fable limit".
  seven_day_overage_included: { window: 'weekly', model: 'fable' },
  seven_day_opus: { window: 'weekly', model: 'opus' },
  seven_day_sonnet: { window: 'weekly', model: 'sonnet' }
};

export class ClaudeLimitTracker {
  /** The last report, for as long as it says that requests are refused. Claude Code reports a change once, not every refusal. */
  private refusal?: SDKRateLimitInfo;
  /** The turn's last answer was a refusal and not the model's. */
  private refused = false;

  reset(): void {
    delete this.refusal;
    this.refused = false;
  }

  observe(info: SDKRateLimitInfo | undefined): void {
    if (info?.status === 'rejected') this.refusal = info;
    else delete this.refusal;
  }

  answered(error: string | undefined): void { this.refused = error === 'rate_limit'; }

  /** The limit that ended a failed turn. What Claude Code reports counts first, and what it wrote fills the gaps. */
  ended(detail: string, now: number): UsageLimit | undefined {
    const { refusal, refused } = this;
    this.refused = false;
    // A long context can need paid credits too. That is about one request, and waiting changes nothing.
    if (/\b1M context\b/.test(detail)) return undefined;
    const said = readUsageLimit(detail, now);
    // Too many requests at once look the same, unless a window was reported as used up.
    const covered = refusal?.overageStatus === 'allowed' || refusal?.overageStatus === 'allowed_warning';
    if (!said && !(refused && refusal && !covered)) return undefined;
    const reported = refusal && this.reported(refusal, now);
    // One reported earlier can be about another limit than this one.
    if (!reported || said?.window && reported.window && said.window !== reported.window || said?.model && said.model !== reported.model) return said ?? {};
    const { credits, ...limit } = { ...said, ...reported };
    // With a reset to wait for, it takes nobody to go on.
    return { ...limit, ...(credits && limit.resetsAt === undefined ? { credits } : {}) };
  }

  private reported({ rateLimitType, resetsAt, overageResetsAt, errorCode }: SDKRateLimitInfo, now: number): UsageLimit {
    // Only Fable is ever refused with this, whatever window the report names. The plan's own reset says nothing about it.
    if (errorCode === 'credits_required' && rateLimitType !== 'seven_day_overage_included') return { model: 'fable', credits: true };
    const seconds = rateLimitType === 'overage' ? overageResetsAt : resetsAt;
    const at = typeof seconds === 'number' ? Math.trunc(seconds * 1000) : undefined;
    const known = at !== undefined && at > now && isResetTime(at, now);
    return {
      ...(rateLimitType ? WINDOWS[rateLimitType] : {}), ...(known ? { resetsAt: at } : {}),
      ...(!known && (rateLimitType === 'overage' || errorCode === 'credits_required') ? { credits: true } : {})
    };
  }
}
