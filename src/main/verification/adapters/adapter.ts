/**
 * How a language tells the app which checks a project has. An adapter only reads files it is handed: it gets no path to
 * open, no shell and no network. To add one, write it beside `rust.ts` and list it in `index.ts`.
 */
import type { Certainty, CheckKind } from '../../../shared/project-verification';
import type { ResultReader } from './results';

/** One folder of the project. Files are named without a path. */
export interface ProjectFolder {
  /** From the project's folder, with forward slashes; empty for the top. */
  path: string;
  files: ReadonlySet<string>;
  /** Undefined if it isn't there or can't be read, which the view then says by itself. */
  read(name: string): Promise<string | undefined>;
}

export interface AdapterCheck {
  kind: CheckKind;
  /** Unique within the folder. */
  name: string;
  command: string | null;
  source: { file: string; detail: string };
  certainty: Certainty;
  caution?: string;
  /** Finds this check in the text of a workflow. */
  inCi?: RegExp;
  /** Nothing else points to it, so without such a workflow it is left out. */
  onlyInCi?: true;
  /** What has to be on this computer to start it. It is only looked for, never started or installed. */
  program?: string;
  /** How its recorded output is read. Without one, what it gives is unknown. */
  result?: ResultReader;
}

export interface AdapterResult {
  name?: string;
  tool?: string;
  checks: AdapterCheck[];
  /** Patterns of the folders that belong to it, if it declares a workspace. */
  members?: string[];
  notes?: string[];
}

export interface LanguageAdapter {
  language: string;
  /** Any of these makes a folder a part of this language. The first one there is named. */
  manifests: readonly string[];
  /** `above`: the folders over it, nearest first, up to the Git root. */
  read(folder: ProjectFolder, above: readonly ProjectFolder[]): Promise<AdapterResult>;
}
