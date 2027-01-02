// Integration supplies an immutable, bot-scoped projection. Never send credentials or raw wire events.
export interface MachineSettings {
  runtime?: string;
  model?: string;
  limit?: number;
}
export interface ComputeMachine {
  id: string;
  label: string;
  online: boolean;
  settings: MachineSettings;
  unavailable?: string; // effective runtime, sign-in or authorization issue
}
export type ComputeEntry =
  | { kind: 'user' | 'assistant' | 'tool' | 'diff' | 'decision' | 'connection'; text: string }
  | { kind: 'pr'; text: string; url: string }
  | { kind: 'approval'; text: string; approval: string; result?: 'allowed' | 'denied' };
export interface ComputeJob {
  id: string;
  title: string;
  machine: string;
  label: string;
  state: string;
  lastUpdate: number; // epoch ms
  delivery: 'unsent' | 'attempted' | 'accepted';
  connected: boolean;
  controls: ('stop' | 'followUp' | 'answer' | 'resume')[];
  history: ComputeEntry[]; // validated, contiguous, deduplicated by Integration
}
export interface BotComputeView {
  port?: number;
  problem?: string;
  relayAvailable?: boolean;
  relayThumbprint?: string;
  botId: string;
  local: string;
  defaultMachine?: string;
  machines: ComputeMachine[];
  inherited: Required<MachineSettings>;
  hosting: boolean;
  cap: number;
  // Local host only. Main chooses the short duration, clears pending host consent on
  // close/expiry/disable and publishes a fresh snapshot. Absent means closed.
  pairingWindowExpiresAt?: number; // epoch ms
  relay: boolean;
  relayPeers: { id: string; label: string }[];
  pairing?: { id: string; fingerprint: string; role: 'host' | 'controller'; confirmed: boolean };
  // Integration must omit checkout from remote projections, even for reciprocal hosts.
  peers: { id: string; label: string; links: { grant: string; project: string; localCheckout?: string }[] }[];
  jobs: ComputeJob[];
  ambiguous?: { request: string; prompt: string; candidates: string[] };
}
export type BotComputeCommand =
  | { kind: 'default'; machine: string }
  | { kind: 'settings'; machine: string; settings: MachineSettings }
  | { kind: 'hosting'; enabled: boolean; cap: number }
  | { kind: 'pairingWindow'; open: boolean }
  | { kind: 'relay'; enabled: boolean }
  | { kind: 'direct'; address: string }
  | { kind: 'pairRelay' | 'link' | 'unpair'; peer: string }
  | { kind: 'confirm' | 'reject'; pairing: string; fingerprint: string }
  | { kind: 'revoke'; grant: string }
  | { kind: 'start'; machine: string; prompt: string }
  | { kind: 'resolve'; request: string; machine: string }
  | { kind: 'cancel' | 'resume' | 'stop'; job: string }
  | { kind: 'retarget'; job: string; machine: string }
  | { kind: 'followUp'; job: string; prompt: string }
  | { kind: 'answer'; job: string; approval: string; allow: boolean };

// Stable callbacks, cached snapshot. Main rechecks authority, pairing generation, job and delivery
// state on every action. link opens a trusted local project/checkout chooser. Reject with safe text.
export interface BotComputePort {
  snapshot: () => BotComputeView | null;
  subscribe: (notify: () => void) => () => void;
  command: (botId: string, command: BotComputeCommand) => Promise<void>;
}
