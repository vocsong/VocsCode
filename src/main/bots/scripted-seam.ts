import type { SessionEvent, SessionEventEnvelope } from '../../shared/session-types';

export interface ScriptedBotContext {
  instructions: string;
  preferences: string | null;
  skills: { name: string; revision: string; content: string }[];
}

export type ScriptedBotInput = { text: string; context: ScriptedBotContext } & (
  { kind: 'conversation' } |
  { kind: 'job'; readProject: (id: string) => Promise<string | undefined>; setAwaitingOwner: (waiting: boolean) => Promise<void> }
);

/** Only a separate test entrypoint supplies this function. No production implementation exists. */
export interface ScriptedBotRunner {
  readonly projects?: ReadonlyMap<string, string>;
  run(input: ScriptedBotInput, emit: (event: Extract<SessionEvent, { type: 'item.upsert' }>) => Promise<void>, signal: AbortSignal): Promise<void>;
}

export type PublishScriptedEvent = (event: { runner: 'scripted'; envelope: SessionEventEnvelope }) => void;
