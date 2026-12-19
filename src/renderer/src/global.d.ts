/** Ambient declarations for the renderer, including the window.harness bridge type. */
import type { VocsCodeApi } from '../../shared/ipc';
import type { KeepAwakeBridge } from '../../shared/keep-awake';
import type { RoutinesBridge } from '@shared/routines';

import type { CompanionLaunch } from '../../shared/mac-companion';

declare global {
  interface Window {
    harness: VocsCodeApi;
    vocsMacControl?: { launch(): Promise<CompanionLaunch> };
    keepAwake?: KeepAwakeBridge;
    routines?: RoutinesBridge;
  }
}

export {};
