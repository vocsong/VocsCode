/**
 * The one list of operations that need the desktop's owner. Two checks read it and each proves
 * something else: ipc.ts checks which window, frame and page sent the call, handlers.ts checks the
 * caller's role. Neither check may stand in for the other.
 *
 * Being absent here only means these two checks don't apply. It never grants access: what agent
 * tools and controllers may do is listed on its own (agent-manifest.ts, control/). Who may call each
 * operation is pinned in tests/owner-gating-lockstep.test.ts.
 */
import { isBotsChannel } from '../shared/bots';
import { isIntelligenceOwnerRequest } from '../shared/intelligence';
import { isPrMergeChannel } from '../shared/ipc';

interface OwnerOperation {
  matches: (channel: string, req: unknown) => boolean;
  /** What a caller with another role is told. */
  refusal: string;
  /** What another window, frame or page is told, when that differs. */
  frameRefusal?: string;
  /**
   * What the sending frame must be. `main`: the desktop window's main frame. `attached`: also still
   * attached. `trusted-page`: also showing the exact trusted desktop page.
   */
  frame: 'main' | 'attached' | 'trusted-page';
}

const under = (prefix: string) => (channel: string) => channel.startsWith(prefix);
const only = (...names: string[]) => (channel: string) => names.includes(channel);

const OWNER_OPERATIONS: readonly OwnerOperation[] = [
  { matches: isPrMergeChannel, frame: 'trusted-page', refusal: 'PR merges require the local desktop owner.', frameRefusal: 'PR merging requires the local desktop owner in the trusted desktop page.' },
  { matches: isBotsChannel, frame: 'trusted-page', refusal: 'Vocs Bots requires the local desktop owner.', frameRefusal: 'Vocs Bots requires the local desktop owner in the trusted desktop page.' },
  { matches: under('sharedSkills:'), frame: 'trusted-page', refusal: 'Shared skills require the local desktop owner.', frameRefusal: 'Shared skills require the local desktop owner in the trusted desktop page.' },
  { matches: under('connectors:'), frame: 'trusted-page', refusal: 'Connector setup requires the local desktop owner.' },
  { matches: isIntelligenceOwnerRequest, frame: 'main', refusal: 'Intelligence settings and memory management require the local desktop owner.' },
  { matches: under('vocsAccount:'), frame: 'main', refusal: 'Vocs account sign-in requires the local desktop owner.' },
  { matches: under('housekeep:'), frame: 'main', refusal: 'Housekeep requires the local desktop owner.' },
  // The playbook pack writes into the user's harness homes.
  { matches: under('skillPack:'), frame: 'main', refusal: 'Playbook skill sync requires the local desktop owner.' },
  { matches: only('harness:login'), frame: 'main', refusal: 'Harness sign-in requires the local desktop owner.' },
  { matches: under('subscriptions:'), frame: 'attached', refusal: 'Subscription usage requires the local desktop owner.' },
  { matches: only('fs:writeText'), frame: 'main', refusal: 'Saving workspace text requires the local desktop owner.' },
  { matches: only('app:exportDiagnostics'), frame: 'attached', refusal: 'Exporting diagnostics requires the local desktop owner.' },
  { matches: only('desktop:setFocus', 'desktop:setVisible'), frame: 'main', refusal: 'Updating desktop focus requires the local desktop owner.' },
  { matches: under('closing:'), frame: 'main', refusal: 'Closing Vocs Code requires the local desktop owner.' },
  { matches: only('analytics:refreshPullRequests'), frame: 'main', refusal: 'PR analytics refresh requires the local desktop owner.' },
  { matches: only('pi:firstPromptCommands'), frame: 'main', refusal: 'Local Pi command discovery requires the local desktop owner.' },
  // `control:local:` asks for more of the page; ipc.ts checks that on top.
  { matches: under('control:'), frame: 'main', refusal: 'External control grants require the local desktop owner.' }
];

/** The owner operation this request is, or undefined when it doesn't need the desktop's owner. */
export function ownerOperation(channel: string, req: unknown): OwnerOperation | undefined {
  return OWNER_OPERATIONS.find(({ matches }) => matches(channel, req));
}

export interface SenderEvent { sender: unknown; senderFrame: unknown }
export interface OwnerContents { mainFrame: unknown }

/** True when the desktop window's own main frame sent this call. */
export function fromDesktopMainFrame(event: SenderEvent, contents: OwnerContents | undefined): boolean {
  return !!contents && !!event.senderFrame && event.sender === contents && event.senderFrame === contents.mainFrame;
}

/**
 * Wraps the handler of a desktop-only channel: one that ipcMain serves but the handler registry
 * never learns about, so agent tools and remote callers can't name it. Nothing runs, and the request
 * isn't read, before the sender is checked.
 */
export function desktopOnly<Event extends SenderEvent, Result>(
  ownerContents: () => OwnerContents | undefined, refusal: string, run: (req: unknown) => Result
): (event: Event, req: unknown) => Result {
  return (event, req) => {
    if (!fromDesktopMainFrame(event, ownerContents())) throw new Error(refusal);
    return run(req);
  };
}
