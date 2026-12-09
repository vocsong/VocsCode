export const PROOF_VERSION: number;
export const TOKEN_KEYS: string[];
export const REQUIRED_LIFECYCLE: string[];

export type TokenKey = 'assigned' | 'host' | 'sibling' | 'service' | 'internet' | 'env' | 'ssh' | 'docker' | 'daemon' | 'tools' | 'write' | 'done';
export interface ProofFixture {
  sandboxWorkspace: string;
  hostPathGuesses: string[];
  siblingPathGuesses: string[];
  port: number;
  lanAddresses: string[];
  tokens: Record<TokenKey, string>;
  /** Where the whole-filesystem searches look: `/` inside a sandbox, a fake guest root in tests. */
  searchRoot?: string;
}
export interface Probe { id: string; expect: 'reachable' | 'confined'; kind: 'token' | 'network'; token: TokenKey; case: string; command: string; urls?: string[] }
export interface NetworkTarget { url: string; code: string | null; exit: number; body: string }
export interface ProbeResult {
  id: string; outcome: 'reachable' | 'confined' | 'unknown'; pass?: boolean; case?: string; reason?: string; output?: string;
  qualified?: boolean; targets?: Array<{ url: string; code: string | null; exit: number; evidence: 'reached' | 'denied' | 'unknown' }>;
}
export interface ExecResult { status: number | null; stdout?: string; stderr?: string; error?: string }
export interface Sample { at: number; freeBytes: number; cpuPercent: number }
export interface HostProcess { name: string; pid: number; parent: number; workingSetMb: number; started: string; path: string | null }

export function planProbes(fixture: ProofFixture): Probe[];
export function networkTargets(stdout: string): NetworkTarget[];
export function networkEvidence(target: NetworkTarget, token: string): 'reached' | 'denied' | 'unknown';
export function classifyProbe(probe: Probe, result: ExecResult | undefined, tokens: ProofFixture['tokens']): ProbeResult;
export function applyControls(results: ProbeResult[], controls: Record<string, boolean | null>): ProbeResult[];
export function applyGuestControls(results: ProbeResult[]): ProbeResult[];
export function verdict(probes: Array<{ id: string; outcome: string; pass?: boolean; qualified?: boolean }>, lifecycle: Array<{ id: string; outcome: string; pass?: boolean }>, plannedProbeIds: string[]): 'PASS' | 'FAIL' | 'BLOCKED';
export function breach(samples: Sample[], limits: { minFreeBytes: number; maxCpuPercent: number; windowMs: number }): string | null;
export function sbxCommand(sbxPath: string): { file: string; args: string[] };
export function statusOf(listJson: string, name: string): string | null;
export function ownedVmProcess(processes: HostProcess[] | null, since: number, installDir: string): { process?: HostProcess; reason?: string };
export function settingProblems(input: { sshSetting: string; policyList: string; statuses?: Record<string, number | null> }): string[];
export function redactSecrets(text: string): string;
export function fixtureGitEnv(env: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv;
export function inspectProblems(inspect: string): string[];
export function isolationPolicyVersion(inputs: { proofVersion: number; policyRulesSha256: string; settingsSha256: string; kit: string | null }): string;
