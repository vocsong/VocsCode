/**
 * One-time startup cleanup of what the retired paired-browser access left on this computer
 * (docs/RELAY.md, "Upgrading from paired-browser builds"): the legacy enrollment secret, the remote
 * audit trail and the paired-browser keys inside the stored relay credential.
 *
 * It runs whether or not the relay connection is on, so it stays local: nothing is sent to the
 * relay here, and a computer whose connection is off stays off. The relay copy of an old transcript
 * mirror is deleted on the next connect instead. Each step is independent; a failure is logged and
 * the step simply runs again on the next start.
 */
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { describeError, type Logger } from '../log';

export interface LegacyRemoteCleanupDeps {
  secrets: { has(id: string): boolean; clear(id: string): Promise<void> };
  host: { dropLegacyCredentialFields(): Promise<void> };
  userData: string;
  log: Logger;
}

export async function retireLegacyRemoteState(deps: LegacyRemoteCleanupDeps): Promise<void> {
  await Promise.all([
    // The enrollment secret only ever registered a computer through browser pairing.
    (async () => {
      if (!deps.secrets.has('remote-enroll')) return;
      await deps.secrets.clear('remote-enroll')
        .catch((e) => deps.log('warn', `remote: could not clear the legacy enrollment secret; retrying on the next start: ${describeError(e)}`));
    })(),
    // The audit trail of paired-browser activity; nothing reads it any more.
    rm(path.join(deps.userData, 'remote-audit.jsonl'), { force: true })
      .catch((e) => deps.log('warn', `remote: could not remove the retired audit trail; retrying on the next start: ${describeError(e)}`)),
    deps.host.dropLegacyCredentialFields()
      .catch((e) => deps.log('warn', `remote: could not rewrite the stored credential without its paired-browser keys: ${describeError(e)}`))
  ]);
}
