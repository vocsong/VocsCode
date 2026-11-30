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
  policyChanged: boolean;
  policyWarning?: string;
  missingPrerequisites: { id: string; blockedBy: string[] }[];
  changed: string[];
  checks: PlannedCheck[];
  offlineSuites: OfflineSuites | null;
  offlineSuitesUnavailable?: string;
  uncovered: string[];
}

export function createCheckPlan(options: CheckPlanOptions): CheckPlan;
