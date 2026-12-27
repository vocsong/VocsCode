import type { SessionMeta } from '../shared/types';

/**
 * Sessions that work in a project. A bot's conversation lives in the bot's own folder, which is not
 * a project, so knowledge, graphs, Builder scans and project lists never see it.
 */
export function projectSessions(store: { list(): SessionMeta[]; get(id: string): SessionMeta | undefined }) {
  const inProject = (meta: SessionMeta | undefined) => (meta && meta.bot?.role !== 'chat' ? meta : undefined);
  const list = () => store.list().filter(inProject);
  const session = (id: string) => inProject(store.get(id));
  return {
    list,
    session,
    knowledgeSessions: () => list().map((s) => ({ id: s.id, title: s.title, projectRoot: s.config.projectRoot, ...(s.archived ? { archived: true } : {}) })),
    graphSession: (id: string) => {
      const meta = session(id);
      return meta && !meta.archived && !meta.controlCreation && meta.cwd && meta.config?.projectRoot ? meta : null;
    },
    intelligenceSession: (id: string) => {
      const meta = session(id);
      return meta && !meta.archived ? meta : null;
    },
    builderLeads: () => list().filter((s) => !s.archived).map(({ id, cwd }) => ({ id, cwd })),
    projectRoots: () => list().map((s) => s.config.projectRoot)
  };
}
