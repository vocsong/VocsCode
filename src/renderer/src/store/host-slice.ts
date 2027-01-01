/**
 * Host lifecycle (boot/resync/reset), settings, model catalog, availability,
 * onboarding, terminals, Vesta agent, updates, remote policy, and toast notifications slice.
 */
import { EMPTY_AGENT_STATE } from '@shared/agent';
import type { AppSettings, HarnessId } from '@shared/types';
import { canInvoke, invoke, on } from '../api';
import * as panes from '../panes';
import { inSidebarView, sidebarViewOf } from '../sessionOrder';
import { applyLayout, bootErrorMessage } from './helpers';
import { getStoreOptions, resetStoreRuntime } from './runtime';
import { receiveSessionList } from './session-list';
import { modelCatalogKey } from './types';
import type { Getter, ModelCatalogEntry, Setter, State, StoreRuntime } from './types';

type HostSliceKeys =
  | 'booted'
  | 'bootError'
  | 'settings'
  | 'modelCatalog'
  | 'availability'
  | 'harnessUpdates'
  | 'availabilityError'
  | 'terminals'
  | 'terminalsLoaded'
  | 'activeTerminal'
  | 'terminalFocusNonce'
  | 'composerInsert'
  | 'onboardingOpen'
  | 'onboardingDismissed'
  | 'onboardingHarness'
  | 'agent'
  | 'updateState'
  | 'processSummary'
  | 'closing'
  | 'desktopFocus'
  | 'agentPrefill'
  | 'toasts'
  | 'boot'
  | 'resync'
  | 'reset'
  | 'setSettings'
  | 'setAgentState'
  | 'openVesta'
  | 'toast'
  | 'dismissToast'
  | 'openNotificationBanner'
  | 'openOnboarding'
  | 'dismissOnboarding'
  | 'recordHarnessAvailability'
  | 'setHarnessUpdates'
  | 'checkHarnessUpdates'
  | 'refreshAvailability'
  | 'ensureModelCatalog'
  | 'refreshModelCatalog'
  | 'setTerminals'
  | 'setActiveTerminal'
  | 'focusTerminal'
  | 'insertIntoComposer'
  | 'clearComposerInsert';

export function createHostSlice(rt: StoreRuntime, toastError: (error: unknown) => void) {
  return (set: Setter, get: Getter): Pick<State, HostSliceKeys> => ({
    booted: false,
    bootError: null,
    settings: null,
    modelCatalog: {},
    availability: {},
    harnessUpdates: {},
    availabilityError: null,
    terminals: [],
    terminalsLoaded: false,
    activeTerminal: {},
    terminalFocusNonce: 0,
    composerInsert: null,
    onboardingOpen: false,
    onboardingDismissed: false,
    onboardingHarness: null,
    agent: EMPTY_AGENT_STATE,
    updateState: { status: 'idle' },
    processSummary: null,
    closing: null,
    desktopFocus: null,
    agentPrefill: null,
    toasts: [],

    boot() {
      if (rt.bootInFlight) return rt.bootInFlight;
      if (get().booted && get().settings && !get().bootError) return Promise.resolve();
      set({ bootError: null, booted: false });
      const storeOptions = getStoreOptions();
      rt.bootInFlight = (async () => {
        // Install the push subscriptions before any round trip: a boot that fails halfway must not
        // leave the store deaf to events, and a reconnect must not need a second boot to listen.
        if (!rt.subscribed) {
          try {
            on('push:sessionsChanged', (update) => void receiveSessionList(rt, get, update).catch(toastError));
            on('push:settingsChanged', (s) => get().setSettings(s));
            on('push:sessionEvent', (env) => get().applyEvent(env));
            on('push:focusSession', ({ sessionId }) => void get().setActive(sessionId).catch(toastError));
            on('push:notificationBanner', (banner) => {
              const id = `t${++rt.toastCounter}`;
              const kind = banner.event === 'turnFailed' ? 'error' : 'info';
              set((s) => {
                const banners = s.toasts.filter((t) => t.banner);
                const oldest = banners.length >= 4 ? banners[0] : undefined;
                return { toasts: [...s.toasts.filter((t) => t !== oldest), { id, kind, text: banner.body, banner }] };
              });
            });
            on('push:terminalsChanged', (list) => get().setTerminals(list));
            on('push:agentState', (s) => get().setAgentState(s));
            on('push:updateState', (s) => set({ updateState: s }));
            on('push:processSummary', (summary) => set({ processSummary: summary }));
            on('push:closing', (closing) => set({ closing }));
            on('push:desktopFocus', (focus) => set({ desktopFocus: focus }));
            on('push:modelCatalogChanged', ({ harness, piRuntime, models }) => {
              if (!Array.isArray(models) || !models.length) return;
              const key = modelCatalogKey(harness, piRuntime);
              set((s) => ({ modelCatalog: { ...s.modelCatalog, [key]: { models, loading: false } } }));
            });
            on('push:harnessUpdatesChanged', (updates) => get().setHarnessUpdates(updates));
            rt.subscribed = true;
          } catch {
            // No usable bridge (a torn-down test window, a failed preload): the invoke below reports
            // the failure; a later boot retries the subscriptions.
          }
        }
        try {
          const before = rt.sessionPush;
          const [settings, list] = await Promise.all([invoke('settings:get', undefined), invoke('sessions:list', undefined)]);
          // Ask only for what this host can serve.
          const terminals = canInvoke('terminal:list') ? await invoke('terminal:list', undefined) : [];
          // Don't rewind the base of the next delta if a push overtook the boot reads.
          const sessions = before === rt.sessionPush || rt.sessionPush?.recovering ? list : get().sessions;
          set({ settings, sessions, terminals, terminalsLoaded: true, booted: true });
          // Refused channels are never invoked: a browser cannot update the app or read Vesta's state.
          if (canInvoke('update:state')) void invoke('update:state', undefined).then((s) => set({ updateState: s })).catch(() => undefined);
          if (canInvoke('agent:state')) void invoke('agent:state', undefined).then((s) => get().setAgentState(s)).catch(() => undefined);
          if (canInvoke('desktop:focus')) void invoke('desktop:focus', undefined).then((focus) => set({ desktopFocus: focus })).catch(() => undefined);
          // A window that reloaded in the middle of the question asks it again.
          if (canInvoke('closing:state')) void invoke('closing:state', undefined).then((closing) => set({ closing })).catch(toastError);
          const inList = sessions.filter((s) => !s.archived && inSidebarView(s, sidebarViewOf(settings)));
          const first = inList[0] ?? sessions.find((s) => !s.archived);
          if (storeOptions.openFirstSessionOnBoot !== false) {
            // A split from the last run comes back when its sessions still exist; otherwise the first
            // session opens exactly as it did before split view existed.
            const restored = panes.restoreLayout(panes.loadStoredLayout(), (id) => sessions.some((s) => s.id === id && !s.archived));
            if (restored && restored.panes.length > 1) await applyLayout(rt, set, get, restored);
            else if (first) await get().setActive(first.id);
            rt.persistLayout = true;
          }
          // Availability probes spawn one subprocess per harness; kicking them off right as the
          // window opens competes with the first git calls and stalls startup under antivirus.
          // On-demand refreshes (dialogs, settings, fork menus) stay immediate.
          if (storeOptions.probeAvailabilityOnBoot !== false) {
            if (rt.availabilityTimer) clearTimeout(rt.availabilityTimer);
            rt.availabilityTimer = setTimeout(() => {
              rt.availabilityTimer = null;
              void get().refreshAvailability();
            }, 2_500);
          }
        } catch (error) {
          set({ booted: false, bootError: bootErrorMessage(error) });
        }
      })().finally(() => {
        rt.bootInFlight = null;
      });
      return rt.bootInFlight;
    },

    async resync() {
      const generation = rt.storeGeneration;
      const before = rt.sessionPush;
      const [settings, sessions] = await Promise.all([invoke('settings:get', undefined), invoke('sessions:list', undefined)]);
      if (generation !== rt.storeGeneration) return;
      // A recovery owns the refresh and may already have shown a newly created row.
      set(before === rt.sessionPush && !before?.recovering ? { settings, sessions } : { settings });
      if (canInvoke('desktop:focus')) {
        void invoke('desktop:focus', undefined).then((focus) => {
          if (generation === rt.storeGeneration) set({ desktopFocus: focus });
        }).catch(() => undefined);
      }
      const active = get().activeId;
      // Force the window even when it is marked loaded; the current items stay on screen until the
      // fresh page replaces them, so a reconnect never blanks the transcript.
      if (active) await get().loadTranscript(active, true);
    },

    reset() {
      resetStoreRuntime(rt);
      // The push subscriptions from boot stay in place: they resolve the store dynamically, and a
      // computer switch must not double-subscribe when the new host boots.
      set({
        booted: false,
        bootError: null,
        settings: null,
        sessions: [],
        activeId: null,
        layout: panes.singlePaneLayout(),
        transcripts: {},
        loaded: {},
        transcriptErrors: {},
        transcriptFloors: {},
        transcriptStarts: {},
        transcriptEarlier: {},
        models: {},
        modelCatalog: {},
        availability: {},
        harnessUpdates: {},
        availabilityError: null,
        terminals: [],
        terminalsLoaded: false,
        activeTerminal: {},
        drafts: {},
        draftSharedSkills: {},
        composerHistory: {},
        archiving: {},
        gitPullRequestPreview: null,
        fileReveal: null,
        subagentReveal: null,
        searchJump: null,
        processSummary: null,
        desktopFocus: null,
        history: [],
        historyIndex: -1
      });
    },

    setSettings(settings) {
      set((s) => {
        // Discovery and its last-good fallback belong to this configuration. Do not resurrect a
        // removed endpoint or an old runtime's catalog after a settings change or in-flight probe.
        // Ignore `modelsUpdatedAt` timestamp bumps so unchanged TTL refreshes never wipe catalogs.
        const catalogInputs = (value: AppSettings) => [
          value.modelOverrides,
          value.providers?.map(({ modelsUpdatedAt: _ignored, ...rest }) => rest),
          value.binaries,
          value.claude
        ];
        const stale = !!s.settings && JSON.stringify(catalogInputs(s.settings)) !== JSON.stringify(catalogInputs(settings));
        if (stale) return { settings, modelCatalog: {} };
        if ((s.settings?.pi?.sdkPath?.trim() || undefined) !== (settings.pi?.sdkPath?.trim() || undefined)) return { settings, modelCatalog: { ...s.modelCatalog, 'pi-sdk': undefined } };
        return { settings };
      });
    },

    setAgentState(agent) {
      set({ agent });
    },

    openVesta(prefill) {
      const current = get().settings?.agent ?? {};
      set((s) => ({ agentPrefill: prefill ? { text: prefill, nonce: (s.agentPrefill?.nonce ?? 0) + 1 } : null }));
      void invoke('settings:update', { agent: { ...current, enabled: true, collapsed: false } }).catch(toastError);
    },

    toast(text, kind = 'info') {
      const id = `t${++rt.toastCounter}`;
      set((s) => ({ toasts: [...s.toasts, { id, kind, text }] }));
      setTimeout(() => get().dismissToast(id), kind === 'error' ? 8000 : 4000);
    },

    dismissToast(id) {
      set((s) => s.toasts.some((t) => t.id === id) ? { toasts: s.toasts.filter((t) => t.id !== id) } : s);
    },

    openNotificationBanner(id) {
      const banner = get().toasts.find((t) => t.id === id)?.banner;
      if (!banner) return;
      get().dismissToast(id);
      void get().setActive(banner.sessionId).catch(toastError);
    },

    openOnboarding(harness) {
      set({ onboardingOpen: true, onboardingHarness: harness ?? null });
    },

    dismissOnboarding() {
      // Dismissal is transient. Only the guide's explicit Finish/Skip actions persist completion.
      set({ onboardingOpen: false, onboardingDismissed: true, modelCatalog: {} });
    },

    recordHarnessAvailability(harness, availability) {
      // A setup card is fresher than an already-in-flight whole-app check. Preserve that card's
      // result without discarding the old check's still-useful results for the other harnesses.
      rt.availabilityOverrides[harness] = rt.availabilityRequest;
      set((s) => ({ availability: { ...s.availability, [harness]: availability } }));
    },

    setHarnessUpdates(updates) {
      if (!updates || typeof updates !== 'object') return;
      set((s) => ({ harnessUpdates: { ...s.harnessUpdates, ...updates } }));
    },

    async checkHarnessUpdates(ids, opts) {
      try {
        const req = ids?.length || opts?.background
          ? { ...(ids?.length ? { ids } : {}), ...(opts?.background ? { background: true } : {}) }
          : undefined;
        const updates = (await invoke('harness:checkUpdates', req)) ?? {};
        get().setHarnessUpdates(updates);
        return updates;
      } catch (e) {
        if (opts?.silent) return {};
        throw e;
      }
    },

    async refreshAvailability() {
      const request = ++rt.availabilityRequest;
      try {
        const availability = await invoke('harness:availability', { refresh: true });
        if (request === rt.availabilityRequest) {
          const fresh = Object.fromEntries(Object.entries(availability).filter(([id]) => (rt.availabilityOverrides[id as HarnessId] ?? 0) < request));
          set((s) => ({ availability: { ...s.availability, ...fresh }, availabilityError: null }));
        }
      } catch (e) {
        if (request === rt.availabilityRequest) set({ availabilityError: e instanceof Error ? e.message : String(e) });
      }
    },

    async ensureModelCatalog(harness, piRuntime) {
      // Present means fetched, failed or in flight: one round trip per lane, not per session.
      if (get().modelCatalog[modelCatalogKey(harness, piRuntime)]) return;
      await get().refreshModelCatalog(harness, piRuntime === 'sdk' ? { piRuntime } : undefined);
    },

    async refreshModelCatalog(harness, context) {
      const key = modelCatalogKey(harness, context?.piRuntime);
      const previous = get().modelCatalog[key];
      const put = (entry: ModelCatalogEntry) => set((s) => ({ modelCatalog: { ...s.modelCatalog, [key]: entry } }));
      // SDK probes use the live Pi profile. Never keep old SDK rows on a failed probe.
      // Vocs Harness lists only models whose credentials it has now, so old rows say nothing either.
      const cacheFallback = key !== 'pi-sdk' && key !== 'vocs-harness';
      const pending: ModelCatalogEntry = { models: cacheFallback ? previous?.models ?? [] : [], loading: true };
      put(pending);
      let result: ModelCatalogEntry;
      try {
        const r = await invoke('harness:models', { harness, ...context });
        if (!Array.isArray(r?.models)) throw new Error('Harness model discovery returned an invalid catalog.');
        result = { models: cacheFallback && r.error && previous?.models.length ? previous.models : r.models, error: r.error, loading: false };
      } catch (e) {
        result = { models: cacheFallback ? previous?.models ?? [] : [], error: e instanceof Error ? e.message : String(e), loading: false };
      }
      // Settings invalidation or a newer refresh owns the catalog now; never resurrect an old request.
      if (get().modelCatalog[key] === pending) put(result);
      return result;
    },

    setTerminals(terminals) {
      set({ terminals, terminalsLoaded: true });
    },

    setActiveTerminal(sessionId, terminalId) {
      set((s) => (s.activeTerminal[sessionId] === terminalId ? {} : { activeTerminal: { ...s.activeTerminal, [sessionId]: terminalId } }));
    },

    focusTerminal() {
      set((s) => ({ terminalFocusNonce: s.terminalFocusNonce + 1 }));
    },

    insertIntoComposer(text) {
      set((s) => ({ composerInsert: { text, nonce: (s.composerInsert?.nonce ?? 0) + 1 } }));
    },

    clearComposerInsert() {
      set({ composerInsert: null });
    }
  });
}
