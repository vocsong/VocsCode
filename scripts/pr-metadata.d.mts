export const REPORT_FIELDS: string[];
export function checkPrMetadata(pr: { title: string; body: string | null | undefined; commits: string[] }): { errors: string[]; warnings: string[] };
