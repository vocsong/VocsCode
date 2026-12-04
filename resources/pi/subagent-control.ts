/** Host-only command and acknowledgement shared by the desktop Pi adapter and the subagents extension. */
export const SUBAGENT_CONTROL_COMMAND = 'vocs-subagent-control';
export const SUBAGENT_CONTROL_MARKER = 'VCODE_SUBAGENT_CONTROL::';
export type SubagentControlKind = 'stop' | 'steer';
