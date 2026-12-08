/**
 * The real context observer with every dependency failing: its emitter, Pi's tool registry and
 * the active tool list all throw. Loaded only by tests/context-observer.integration.test.ts to
 * prove a broken observer still leaves Pi's requests and the session unchanged (CTX-01).
 */
import { observeContext, type PiObserverHost } from '../../resources/pi/vocs-code-context';

export default function failingContextObserver(pi: PiObserverHost): void {
  const fail = (): never => { throw new Error('deliberate observer failure'); };
  observeContext({ on: pi.on.bind(pi), getAllTools: fail, getActiveTools: fail }, { emit: fail });
}
