/**
 * The harness and provider SDKs, each loaded the first time something uses it (see
 * util/lazy-module.ts). Import types from the packages directly; take values from here, so starting
 * the app never waits on a client library a session has not asked for yet.
 */
import { lazyModule } from './util/lazy-module';

export const claudeAgentSdk = lazyModule(() => import('@anthropic-ai/claude-agent-sdk'));
export const anthropicSdk = lazyModule(() => import('@anthropic-ai/sdk').then((m) => m.default));
export const openaiSdk = lazyModule(() => import('openai').then((m) => m.default));
export const cursorSdk = lazyModule(() => import('@cursor/sdk'));
