// The worker serves only Pi; importing the adapter directly keeps every other harness SDK out of the bundle.
import { PiAdapter } from '../main/harness/pi';
import { piSdkStatus } from '../main/pi/sdk-runtime';
import { runWorker } from './host';
import { prepareOfflineProfile, safeStartupMessage, scrubWorkerEnvironment } from './offline-profile';

const protocolWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);

// No top-level await: the bundle is one module with lazily imported modules inlined after this
// body, so awaiting here would serve requests before those modules are initialized.
process.exitCode = 1; // Kept if the event loop drains before the worker settles.
void runWorker(process.stdin, (line) => { protocolWrite(line); }, (ctx, start) => {
  // Only the Pi Session lane uses the offline allowlist and disposable Pi home.
  scrubWorkerEnvironment(process.env);
  const { profile, sdk } = start.harness;
  prepareOfflineProfile(process.env, profile);
  return { adapter: new PiAdapter(ctx), harnessVersion: piSdkStatus(ctx.runtime, sdk).version ?? null };
}, safeStartupMessage).then((code) => { process.exitCode = code; });
