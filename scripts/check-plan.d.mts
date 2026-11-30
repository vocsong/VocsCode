export interface CheckPlanOptions {
  cwd?: string;
  base: string;
  candidate: string;
  available?: readonly string[];
}

export interface CheckReason {
  rule: string;
  paths: string[];
}

export type PlannedCheck = {
  id: string;
  required: boolean;
  reasons: CheckReason[];
  offlineSuitesUnavailable?: string;
  kind: 'command' | 'suite' | 'manual' | 'live';
} & (
  | { command: string; procedure?: never }
  | { procedure: string; command?: never }
) & (
  | { status: 'selected' }
  | { status: 'blocked'; blockedBy: string[] }
);

export interface OfflineSuites {
  criterion: 'offline.changed-tests';
  base: string;
  mode: 'affected' | 'full-toolchain';
  reason: string;
  suites: string[];
  platform: NodeJS.Platform;
  nodeVersion: string;
  vitestVersion: string;
  note?: 'empty selection is not behavioral proof';
}

export interface CheckPlan {
  version: 1;
  base: string;
  candidate: string;
  policySource: 'base' | 'candidate-bootstrap';
  /** True only for a policy read from the base commit. */
  trusted: boolean;
  /** Always true during candidate bootstrap. */
  policyChanged: boolean;
  plannerChanged: boolean;
  empty?: true;
  note?: 'no changed paths; nothing selected is not proof';
  policyWarning?: string;
  missingPrerequisites: { id: string; blockedBy: string[] }[];
  changed: string[];
  checks: PlannedCheck[];
  proposed: PlannedCheck[];
  proposedUnavailable?: string;
  offlineSuites: OfflineSuites | null;
  offlineSuitesUnavailable?: string;
  uncovered: string[];
}

export function matchesPolicyGlob(file: string, glob: string): boolean;
export function createCheckPlan(options: CheckPlanOptions): CheckPlan;
