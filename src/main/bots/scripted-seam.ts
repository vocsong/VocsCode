import type { SessionEvent, SessionEventEnvelope } from '../../shared/session-types';

/** Only a separate test entrypoint supplies this function. No production implementation exists. */
export interface ScriptedBotRunner {
  run(input: { kind: 'conversation' | 'job'; text: string }, emit: (event: Extract<SessionEvent, { type: 'item.upsert' }>) => Promise<void>, signal: AbortSignal): Promise<void>;
}

export type PublishScriptedEvent = (event: { runner: 'scripted'; envelope: SessionEventEnvelope }) => void;
