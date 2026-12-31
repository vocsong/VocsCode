/** Startup phase 1: what is kept on disk. Settings, the vault and the session store, then what is derived from them. */
import { AppInstructions } from '../app-instructions';
import { AnalyticsStore } from '../analytics';
import { repriceClaudeFallbackTranscripts } from '../analytics-migrations';
import { projectSessions } from '../bootstrap-sessions';
import { connectorVaultIds, forgetInactive } from '../mcp/connector-grants';
import { SearchIndex } from '../search';
import { SecretStore } from '../secrets';
import { SettingsStore } from '../settings';
import { SqliteWorkerHost } from '../sqlite/host';
import { SessionStore } from '../store';
import { VOCS_ACCOUNT_VAULT_IDS } from '../vocs-account';
import { VOCS_HUB_VAULT_IDS } from '../vocs-hub';
import type { BootContext } from './context';

type StoresDeps = Pick<BootContext, 'userData' | 'log' | 'diagnostics'>;
export type Stores = Readonly<Awaited<ReturnType<typeof loadStores>>>;

export async function loadStores({ userData, log, diagnostics }: StoresDeps) {
  const settings = new SettingsStore(userData, log);
  // The relay identity, a Vocs sign-in kept on this computer and a Vocs MCP Hub connection never
  // fall back to obfuscated storage on disk: without a real OS keychain they live for this run only.
  const secrets = new SecretStore(userData, log, { sessionOnly: ['remote-host', 'remote-enroll'], keychainOnly: [...VOCS_ACCOUNT_VAULT_IDS, ...VOCS_HUB_VAULT_IDS, ...connectorVaultIds] });
  const store = new SessionStore(userData, log, diagnostics);
  await Promise.all([
    diagnostics.span({ subsystem: 'boot', event: 'boot.settings_load' }, () => settings.load()),
    diagnostics.span({ subsystem: 'boot', event: 'boot.secrets_load' }, () => secrets.load()),
    diagnostics.span({ subsystem: 'boot', event: 'boot.store_load' }, () => store.load())
  ]);
  const purgeGrants = () => forgetInactive(settings.get().mcpServers ?? [], secrets).catch(() => log('warn', 'Could not erase an inactive connector grant.'));
  await purgeGrants();
  settings.onChange(() => { void purgeGrants(); });
  return { settings, secrets, store };
}

type DerivedStoresDeps = Pick<BootContext, 'userData' | 'log' | 'diagnostics'> & Pick<Stores, 'settings' | 'store'>;
export type DerivedStores = Readonly<ReturnType<typeof openDerivedStores>>;

/** Starts loading the analytics ledger and the search index; `analyticsReady` and `searchReady` settle when they are loaded. */
export function openDerivedStores({ userData, log, diagnostics, settings, store }: DerivedStoresDeps) {
  const projects = projectSessions(store);
  // The app's own instruction layer (Settings → Instructions), shared by the session manager and
  // the settings handlers so both read the same files.
  const appInstructions = new AppInstructions(userData, log);
  // Shared worker-thread SQLite host owning search.db, intelligence/memory.db, and analytics-executions.db off the UI thread.
  const sqliteWorker = new SqliteWorkerHost({ log, diagnostics });
  const analytics = new AnalyticsStore(userData, { log, worker: sqliteWorker, diagnostics });
  const providers = settings.get().providers;
  const analyticsReady = diagnostics.span({ subsystem: 'boot', event: 'boot.analytics_load' }, async () => {
    await analytics.load(store.list(), (id) => store.readTranscript(id), providers, {
      transcriptStamp: (id) => store.transcriptStamp(id)
    });
    // Spend the Claude adapter recorded at the CLI's fallback rates before it priced third-party
    // models from the app catalog is corrected here, once and before anything reads it.
    if (analytics.repricedSessions.length) {
      await repriceClaudeFallbackTranscripts(analytics.repricedSessions, store, providers, log);
    }
  });

  // Deep search index: derived from transcripts, so it lives beside them and rebuilds itself.
  const search = new SearchIndex(userData, { store, log, worker: sqliteWorker });
  const searchReady = diagnostics.span({ subsystem: 'sqlite', event: 'boot.search_init' }, () => search.init());
  return { projects, appInstructions, sqliteWorker, analytics, analyticsReady, search, searchReady };
}
