import type { SessionEventEnvelope, SessionMeta, TranscriptItem } from '../shared/types';
import { managedAt, ordinarySessions, ordinaryTranscript } from './managed-content';

type SessionSource = {
  list(): SessionMeta[];
  get(id: string): SessionMeta | undefined;
  readTranscript(id: string): Promise<TranscriptItem[]>;
};

/** The ordinary-session view used by desktop startup consumers, never by owner Bot history. */
export function bootstrapSessions(store: SessionSource) {
  const get = (id: string) => store.get(id);
  const list = () => ordinarySessions(store.list());
  const session = (id: string) => managedAt(get, id) ? undefined : get(id);
  return {
    list,
    transcript: (id: string) => ordinaryTranscript(get, (id) => store.readTranscript(id), id),
    knowledgeSessions: () => list().map((s) => ({ id: s.id, title: s.title, projectRoot: s.config.projectRoot, ...(s.archived ? { archived: true } : {}) })),
    passiveSession: session,
    graphSession: (id: string) => {
      const meta = session(id);
      return meta && !meta.archived && !meta.controlCreation && meta.cwd && meta.config?.projectRoot ? meta : null;
    },
    intelligenceSession: (id: string) => {
      const meta = session(id);
      return meta && !meta.archived ? meta : null;
    },
    hasSession: (id: string) => !!session(id),
    pushEvent: (deliver: (env: SessionEventEnvelope) => void) => (env: SessionEventEnvelope) => {
      if (!managedAt(get, env.sessionId)) deliver(env);
    },
    pushSessions: (deliver: (rows: SessionMeta[]) => void) => (rows: SessionMeta[]) => deliver(ordinarySessions(rows)),
    builderLeads: () => list().filter((s) => !s.archived).map(({ id, cwd }) => ({ id, cwd })),
    projectRoots: () => list().map((s) => s.config.projectRoot)
  };
}
