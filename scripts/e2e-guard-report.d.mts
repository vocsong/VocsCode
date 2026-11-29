export type ReportedTest = { file?: string; title?: string; ancestorTitles?: string[]; fullName?: string; status?: string };

export function validateE2eReport(
  reportText: string | undefined,
  files: string[],
  childStatus: number | null,
  cwd?: string,
  options?: { expectedSkip?: (test: ReportedTest) => boolean }
): { passed: number; failed: number; skipped: number; expectedSkips: number; problems: string[] };
