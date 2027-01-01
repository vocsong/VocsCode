/** What the user corrected about a project, kept in the app's own data and never in the project. */
import path from 'node:path';
import { z } from 'zod';
import type { ProjectCorrection, ProjectVerification } from '../../shared/project-verification';
import { diskFs as fs } from '../util/disk-fs';
import { writeJson } from '../util/fs';
import { pathKey } from '../util/paths';
import { discoverProject } from './discover';

const name = z.string().min(1).max(250);
const schema = z.strictObject({ version: z.literal(1), projects: z.record(z.string(), z.strictObject({ remote: name.optional(), target: name.optional() })) });
type Saved = z.infer<typeof schema>;

export class ProjectVerifications {
  private readonly file: string;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(userData: string) { this.file = path.join(userData, 'project-verification.json'); }

  async read(root: string): Promise<ProjectVerification> {
    const saved = await this.load();
    const found = await discoverProject(root, saved?.projects[pathKey(root)]);
    return saved ? found : { ...found, notes: ['What you corrected earlier could not be read, so this is only what was found.', ...found.notes] };
  }

  /** Only what the project has can be chosen. Changes what this view reads, and nothing in the project. */
  async correct({ root, remote, target }: ProjectCorrection): Promise<ProjectVerification> {
    const change = async () => {
      const saved = await this.load();
      if (!saved) throw new Error('What you corrected earlier can’t be read, so nothing was changed.');
      const { git } = await discoverProject(root, saved.projects[pathKey(root)]);
      if (remote && !git?.remotes.some((entry) => entry.name === remote)) throw new Error('This project has no such remote.');
      const next = { ...saved.projects[pathKey(root)] };
      if (remote !== undefined) { if (remote) next.remote = remote; else delete next.remote; }
      if (target && !(await discoverProject(root, next)).git?.branches.includes(target)) throw new Error('This project has no such branch.');
      if (target !== undefined) { if (target) next.target = target; else delete next.target; }
      const projects = { ...saved.projects, [pathKey(root)]: next };
      if (!Object.keys(next).length) delete projects[pathKey(root)];
      await writeJson(this.file, { version: 1, projects } satisfies Saved);
    };
    // One after the other, also after one that failed.
    this.writing = this.writing.then(change, change);
    await this.writing;
    return this.read(root);
  }

  /** Undefined: there is something that can't be read. It is left as it is. */
  private async load(): Promise<Saved | undefined> {
    try {
      return schema.safeParse(JSON.parse(await fs.readFile(this.file, 'utf8'))).data;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { version: 1, projects: {} } : undefined;
    }
  }
}
