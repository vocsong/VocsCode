export const SESSION_ID_ENV = 'VOCS_CODE_SESSION_ID';

export function withSessionId<T extends NodeJS.ProcessEnv>(env: T, id: string): T & Record<typeof SESSION_ID_ENV, string> {
  const sessionEnv = { ...env };
  scrubInheritedSessionId(sessionEnv);
  return Object.assign(sessionEnv, { [SESSION_ID_ENV]: id });
}

/** A desktop launched from a session must not pass that session's ID to unrelated children. */
export function scrubInheritedSessionId(env = process.env): void {
  delete env[SESSION_ID_ENV];
  // Windows treats differently cased keys as the same variable at the process boundary.
  if (process.platform === 'win32') {
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === SESSION_ID_ENV) delete env[key];
    }
  }
}
