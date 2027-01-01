/** What the app found in a project by reading it. Built by `src/main/verification/discover.ts`, which never runs any of it. */

/** In the order they are shown. `other`: a script that checks something, or several things at once. */
export const CHECK_KINDS = ['types', 'lint', 'format', 'build', 'test', 'e2e', 'other'] as const;
export type CheckKind = (typeof CHECK_KINDS)[number];

/** `sure`: its name and what it starts say the same. `likely`: only one of them. `guess`: a tool is set up, but no script starts it. */
export type Certainty = 'sure' | 'likely' | 'guess';

/** A check the project seems to have. That it was found says nothing about whether it passes, or ever ran. */
export interface FoundCheck {
  id: string;
  kind: CheckKind;
  /** How someone would start it in `folder`. null: no script does. */
  command: string | null;
  /** From the project's folder, with forward slashes; empty for the top. */
  folder: string;
  source: { file: string; detail: string };
  certainty: Certainty;
  /** Workflow files that name it. */
  ci: string[];
  /** Why it isn't suggested although it was found. */
  caution?: string;
}

/** One folder with a manifest: the project itself, or a part of a monorepo. */
export interface ProjectPart {
  folder: string;
  name?: string;
  language: string;
  manifest: string;
  /** npm, pnpm and the like. */
  tool?: string;
  /** The app can't read this language's checks yet. */
  unsupported?: true;
  /** A workspace is declared above it, and it isn't in its list. */
  unlisted?: true;
}

export type DocumentKind = 'instructions' | 'ci' | 'lockfile' | 'hooks';
export interface ProjectDocument { kind: DocumentKind; file: string; detail?: string }

/** `folder-only`: it isn't on the target branch, so it doesn't count yet. `broken` and `unreadable` are errors, never "none". */
export type PolicyState = 'on-target' | 'folder-only' | 'broken' | 'unreadable' | 'none';

export interface ProjectGit {
  root: string;
  branch?: string;
  worktrees: string[];
  remotes: { name: string; url: string }[];
  remote?: string;
  branches: string[];
  /** The branch work most likely lands on. `why` says what that rests on. */
  target?: { name: string; ref: string; why: string };
  /** What the user set instead of what was found. */
  corrected: { remote?: string; target?: string };
}

export interface ProjectVerification {
  folder: string;
  git: ProjectGit | null;
  parts: ProjectPart[];
  checks: FoundCheck[];
  documents: ProjectDocument[];
  policy: { state: PolicyState; file: string };
  /** Ids of checks to begin with, where no policy counts. A suggestion: nothing reads it as a rule. */
  starter: string[] | null;
  /** What could not be read or was left out. */
  notes: string[];
  at: number;
}

/** null goes back to what was found. */
export interface ProjectCorrection { root: string; remote?: string | null; target?: string | null }
