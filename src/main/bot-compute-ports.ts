import type { Start } from '../shared/bot-compute-runner';
import type { BotJobs } from './bots/jobs';

export type Link = { checkout: string; identity: string };
export interface CheckoutService {
  inspect(path: string): Promise<Link>;
  prepare(link: Link, start: Start): Promise<{ path: string; branch: string }>;
}
export interface HostPolicy {
  /** Hold a normal host slot through checkout, binding and first dispatch. */
  reserve?(start: Start, launch: () => Promise<void>): Promise<void>;
  /** A settled session stays addressable for follow-ups without holding a running slot. */
  settled?(session: string): boolean;
  canFollowUp?(start: Start, session: string): boolean;
  /** Throw on denial. The host, never the controller, chooses limits and sandbox. */
  check(start: Start, operation: 'launch' | 'control' | 'event'): void;
  settings(start: Start): { inheritedLimit: number; limit?: number; hostCap: number; runtime?: string; model?: string };
  unavailable(start: Start): Promise<'runtime' | 'sign-in' | 'model' | undefined>;
}
export type Decision = { action: 'tool' | 'merge'; summary: string; card: string; revision: string };
export interface LocalJobs extends Pick<BotJobs, 'message' | 'stop'> {
  /** Durable lookup by compute UUID, including ended jobs. Never infer absence from a timeout. */
  lookup(job: string): Promise<{ id: string; ended: boolean } | undefined>;
  /** Register UUID before execution; enforce sandbox, normal approvals and scheduler gates at actual dispatch. */
  startRestricted(start: Start, tree: { path: string; branch: string }, authorize: () => void): Promise<string>;
  /** Compare-and-consume the exact pending local card revision. */
  decide(id: string, decision: Decision, allow: boolean): Promise<void>;
}
