/**
 * One typed `HarnessContext` for adapter tests. The object literal below must satisfy the
 * interface, so a new required member is a single compile error here instead of a silent gap in
 * every hand-built mock cast with `as unknown as HarnessContext`.
 *
 * Defaults are inert: callbacks are `vi.fn()` spies that do nothing (or resolve empty), plain
 * values are empty. `session`, `settings` and `runtime` have no meaningful neutral value, so their
 * defaults throw a clear error when an adapter reaches them; pass an override when a test needs
 * them. Optional members (`appInstructions`) stay absent, as they are in hosts without that layer.
 */
import { vi } from 'vitest';
import type { HarnessContext } from '../../src/main/harness/types';
import type { RuntimePaths, RuntimeResolver } from '../../src/main/runtime';

/**
 * A stand-in for `RuntimeResolver`. The real class has private members, so no object literal can
 * satisfy it structurally; tests stub only the methods their adapter calls, often with loosely
 * shaped return values. The factory narrows this to `RuntimeResolver` in one place.
 */
export type TestRuntime = {
  [K in 'resolve' | 'resource' | 'availability']?: (...args: never[]) => unknown;
} & { runtimePaths?: Partial<RuntimePaths> };

export type TestHarnessContextOverrides = Partial<Omit<HarnessContext, 'runtime'>> & {
  runtime?: RuntimeResolver | TestRuntime;
};

const notStubbed = (member: string) => () => {
  throw new Error(`makeTestHarnessContext: ${member} is not stubbed; pass it as an override`);
};

const unstubbedRuntime: TestRuntime = {
  resolve: notStubbed('runtime.resolve'),
  resource: notStubbed('runtime.resource'),
  availability: notStubbed('runtime.availability'),
};

export function makeTestHarnessContext(overrides: TestHarnessContextOverrides = {}): HarnessContext {
  const { runtime = unstubbedRuntime, ...rest } = overrides;
  const ctx: HarnessContext = {
    sessionId: 'test-session',
    session: vi.fn(notStubbed('session')),
    settings: vi.fn(notStubbed('settings')),
    // Narrow cast: see TestRuntime. Every other member is checked against HarnessContext.
    runtime: runtime as RuntimeResolver,
    // Empty, so `ctx.sessionDir && ...` guards behave as they do with no session directory.
    sessionDir: '',
    permissionMode: vi.fn(() => 'ask' as const),
    effort: vi.fn(() => undefined),
    getApiKey: vi.fn(async () => undefined),
    mcpServers: vi.fn(async () => []),
    ownedMcpIds: vi.fn(() => []),
    emit: vi.fn(),
    requestApproval: vi.fn(async () => ({ optionId: 'deny' })),
    updateRef: vi.fn(),
    updateMeta: vi.fn(),
    log: vi.fn(),
    readJson: vi.fn(async () => null),
    writeJson: vi.fn(async () => {}),
    ...rest,
  };
  return ctx;
}
