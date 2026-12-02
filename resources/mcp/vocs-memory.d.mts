export function parseFrontmatter(text: string): { raw: Record<string, unknown>; body: string } | null;

export function loadPages(options: {
  root: string;
  branchRoot?: string | null;
  projectRoot?: string | null;
  branch?: string | null;
}): Promise<{
  abs: string;
  id: string;
  title: string;
  kind: string;
  status: string;
  scope: 'repo' | 'branch';
  branch?: string;
  evidenceCount?: number;
  body: string;
}[]>;
