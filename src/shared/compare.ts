/** The order `.sort()` uses for strings without a comparator: by UTF-16 code unit, the same on every PC and in every language. */
export const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
