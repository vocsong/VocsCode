export const TITLE_TYPES: string[];
export const REPORT_FIELDS: string[];
export function checkTitle(title: string, label?: string): string[];
export function checkBody(body: string | null | undefined, author?: string): string[];
export function checkCommitMessage(message: string): string[];
