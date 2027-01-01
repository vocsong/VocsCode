export const MOST_NAMES: number;
export interface GroupTests {
  passed: number; failed: number; skipped: number;
  /** Skips no gate in the test file explains. */
  undeclaredSkips: number; undeclaredNames: string[];
  files: number; filesSha256: string;
  /** Which tests ran, by name: shards can share a file, never a test. */
  testsSha256: string; success: boolean;
}
export function countTests(report: unknown, root: string, declared: (test: { file?: string; title?: string; ancestorTitles?: string[] }) => boolean): GroupTests | null;
