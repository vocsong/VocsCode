type Pack = { hash: string; version: number };
type Comparison = { base: Pack & { commit: string }; candidate: Pack };

export type SkillPackVersionResult =
  | (Comparison & { exitCode: 0 })
  | (Comparison & { exitCode: 1; diagnostic: string })
  | { exitCode: 2; diagnostic: string };

export function checkSkillPackVersion(root: string, ref?: string): SkillPackVersionResult;
