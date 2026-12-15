type AuthStatus = {
  authenticated: boolean | 'unknown';
  authMethod: 'subscription' | 'api-key' | 'other' | undefined;
};

/** Interpret the CLI's status, never its credential store or any identity in its output. */
export function readClaudeAuthStatus(login: {
  code: number | null; stdout: string; timedOut?: boolean; truncated?: boolean;
} | undefined): AuthStatus {
  const unknown: AuthStatus = { authenticated: 'unknown', authMethod: undefined };
  if (login && !login.timedOut && !login.truncated) {
    try {
      const auth = JSON.parse(login.stdout) as { loggedIn?: unknown; authMethod?: unknown };
      if (auth?.loggedIn === false) return { authenticated: false, authMethod: undefined };
      if (auth?.loggedIn === true && login.code === 0) {
        const authMethod = auth.authMethod === 'claude.ai' ? 'subscription'
          : typeof auth.authMethod === 'string' && /api[_ -]?key|console/i.test(auth.authMethod) ? 'api-key' : 'other';
        return { authenticated: true, authMethod };
      }
    } catch {
      // Older CLIs may not support auth status: unknown is not ready.
      return unknown;
    }
  }
  return unknown;
}
