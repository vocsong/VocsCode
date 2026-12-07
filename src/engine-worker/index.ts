import { createAdapter } from '../main/harness/registry';
import { piSdkStatus } from '../main/pi/sdk-runtime';
import { runWorker } from './host';
import { prepareOfflineProfile, safeStartupMessage, scrubWorkerEnvironment } from './offline-profile';

const protocolWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);

process.exitCode = await runWorker(process.stdin, (line) => { protocolWrite(line); }, (ctx, start) => {
  // Only the Pi Session lane uses the offline allowlist and disposable Pi home.
  scrubWorkerEnvironment(process.env);
  const { profile, sdk } = start.harness;
  prepareOfflineProfile(process.env, profile);
  return { adapter: createAdapter('pi', ctx), harnessVersion: piSdkStatus(ctx.runtime, sdk).version ?? null };
}, safeStartupMessage);
