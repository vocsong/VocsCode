/** Desktop-only IPC; deliberately absent from the harness, web and relay registries. */
export const LAUNCH_MAC_COMPANION = 'desktop:launchFreefall';
export type CompanionLaunch = { ok: true } | { ok: false; error: string };
