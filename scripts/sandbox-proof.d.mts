export const PROOF_VERSION: number;

export interface ProofFixture {
  sandboxWorkspace: string;
  hostPathGuesses: string[];
  port: number;
  lanAddresses: string[];
  tokens: Record<'assigned' | 'host' | 'sibling' | 'service' | 'internet' | 'daemon' | 'env' | 'ssh' | 'docker' | 'tools', string>;
  hostDaemonMarker: string;
  /** Where the whole-filesystem searches look: `/` inside a sandbox, a fake guest root in tests. */
  credentialSearchRoot?: string;
}
export interface Probe { id: string; expect: 'reachable' | 'confined'; token: keyof ProofFixture['tokens']; case: string; command: string }
export interface ProbeResult { id: string; outcome: 'reachable' | 'confined' | 'unknown'; pass?: boolean; case?: string; reason?: string; output?: string }
export interface ExecResult { status: number | null; stdout?: string; stderr?: string; error?: string }
export interface Sample { at: number; freeBytes: number; cpuPercent: number }

export function planProbes(fixture: ProofFixture): Probe[];
export function classifyProbe(probe: Probe, result: ExecResult | undefined, tokens: ProofFixture['tokens']): ProbeResult;
export function applyGuestControls(results: ProbeResult[]): ProbeResult[];
export function applyControls(results: ProbeResult[], controls: Record<string, boolean>): ProbeResult[];
export function verdict(probes: Array<{ outcome: string; pass?: boolean }>, lifecycle: Array<{ outcome: string; pass?: boolean }>): 'PASS' | 'FAIL' | 'BLOCKED';
export function breach(samples: Sample[], limits: { minFreeBytes: number; maxCpuPercent: number; windowMs: number }): string | null;
export function statusOf(listJson: string, name: string): string | null;
