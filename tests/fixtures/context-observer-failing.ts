/**
 * The real context observer with its dependencies failing, for tests/context-observer.integration.test.ts
 * (CTX-01). Its emitter always throws, and on the first model call reading the context's model
 * throws inside a handler. Each injected failure is appended to the file named by
 * CTX_FAILING_OBSERVER_WITNESS, so the test can prove the failures really happened inside Pi.
 */
import { appendFileSync } from 'node:fs';
import { observeContext, type PiObserverHost } from '../../resources/pi/vocs-code-context';

export default function failingContextObserver(pi: PiObserverHost): void {
  const witness = process.env.CTX_FAILING_OBSERVER_WITNESS;
  const record = (what: string) => { if (witness) appendFileSync(witness, `${what}\n`); };
  let modelReads = 0;
  observeContext({
    on: (name, handler) => pi.on(name, (event, ctx) => handler(event, Object.defineProperty({ ...ctx }, 'model', {
      get() {
        if (modelReads++ === 0) { record('handler'); throw new Error('deliberate observer failure'); }
        return ctx.model;
      },
    }))),
  }, { emit: () => { record('emit'); throw new Error('deliberate observer failure'); } });
}
