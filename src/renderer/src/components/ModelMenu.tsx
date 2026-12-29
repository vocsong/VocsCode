/**
 * The composer's model panel: Harness → Model → Effort, read left to right like a column browser,
 * with the current path as a breadcrumb. Model, effort and Fast changes keep the panel open so all
 * three can be set together; switching harness closes it, because the catalog belongs to the harness.
 */
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type KeyboardEvent, type RefObject } from 'react';
import { resizeObserver } from '../resize-observer';
import type { EffortLevel, ModelInfo, ModelRef, SessionMeta } from '../../../shared/types';
import { EFFORT_LEVELS, HARNESS_BY_ID } from '../../../shared/harness-meta';
import { modelName, modelRefName } from '../../../shared/model-names';
import type { SessionControlOption } from '../session-controls';
import { invoke } from '../api';
import { useCanInvoke } from '../capabilities';
import { fmtTokens, harnessShort } from '../format';
import { useStore } from '../store';
import { Icon, Spinner } from './ui';
import { FastModeSwitch } from './FastModeSwitch';
import { switchSessionHarness, useHarnessChoices } from './SwitchHarness';

const NO_FAVORITES: ModelRef[] = [];
const ITEM = '[data-mpc-item]:not([disabled])';
/** The panel's full height, and the least room above the pill before it opens below instead. */
const PANEL_HEIGHT = 500;
const MIN_ROOM = 320;
/** Gap to the pill plus margin to the window edge. */
const EDGE = 16;

const sameModel = (m: ModelInfo, ref?: ModelRef) => !!ref && m.provider === ref.provider && m.id === ref.model;

export function ModelMenu({
  session,
  models,
  loading,
  error,
  current,
  emptyText,
  effortSupported,
  effortLevels,
  effort,
  noEffortNote,
  onSelect,
  onSelectCustom,
  onEffort,
  close
}: {
  session: SessionMeta;
  models: ModelInfo[];
  loading: boolean;
  error?: string;
  current?: ModelRef;
  emptyText: string;
  /** Harnesses that take no reasoning effort show a note in place of the levels. */
  effortSupported: boolean;
  effortLevels: SessionControlOption<EffortLevel>[];
  effort?: EffortLevel;
  noEffortNote: string;
  onSelect: (m: ModelInfo) => void;
  onSelectCustom: (id: string) => void;
  onEffort: (level: EffortLevel) => void;
  close: () => void;
}) {
  const { choices, reason } = useHarnessChoices(session);
  const availabilityError = useStore((s) => s.availabilityError);
  const refreshAvailability = useStore((s) => s.refreshAvailability);
  const toast = useStore((s) => s.toast);
  const fastRequested = !!session.config.fastMode;
  const currentInfo = models.find((m) => sameModel(m, current));
  const here = choices.find((c) => c.current);
  const ref = useRef<HTMLDivElement>(null);
  const place = usePlacement(ref);
  const scale = effortSupported ? effortScale(session, effortLevels) : [];
  const effortStop = scale.find((l) => l.level === effort && l.supported)?.level ?? scale.find((l) => l.supported)?.level;

  // Pointer presses are the Dropdown's to judge (outside closes, the pill toggles); this only tracks
  // whether one is in progress so a focus change it causes is not mistaken for keyboard focus leaving.
  const pressing = useRef(false);
  useEffect(() => {
    const down = () => { pressing.current = true; };
    const up = () => { setTimeout(() => { pressing.current = false; }); };
    document.addEventListener('pointerdown', down, true);
    document.addEventListener('pointerup', up, true);
    // A touch that turns into a scroll ends in pointercancel, not pointerup.
    document.addEventListener('pointercancel', up, true);
    return () => {
      document.removeEventListener('pointerdown', down, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('pointercancel', up, true);
    };
  }, []);
  // Tabbing out of the panel either way (including back to the pill) dismisses it, as a menu does;
  // a dialog it opened (Fast mode's confirmation) does not count as leaving.
  const onBlur = (e: FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as Element | null;
    if (!next || pressing.current || e.currentTarget.contains(next) || next.closest('[role="dialog"]')) return;
    close();
  };

  return (
    <div
      ref={ref}
      className="model-panel"
      data-side={place.side}
      style={{ '--mpc-room': `${place.room}px` } as CSSProperties}
      onKeyDown={navigate}
      onBlur={onBlur}
    >
      <div className="mpc-crumbs" aria-label="Current selection">
        <span className="mpc-crumb">{here?.label ?? session.config.harness}</span>
        <Icon name="chevronRight" size={12} />
        <span className="mpc-crumb" title={modelRefName(current)}>{current ? modelName(current.provider, current.model) : 'Default model'}</span>
        <Icon name="chevronRight" size={12} />
        <span className="mpc-crumb">{effort ?? 'default'}</span>
        {fastRequested && <span className="mpc-crumb-fast"><Icon name="bolt" size={11} /> Fast</span>}
      </div>
      <div className="mpc-cols">
        <div className="mpc-col mpc-col-side" role="group" aria-label="Harness" data-mpc-col="">
          <div className="mpc-head">Harness</div>
          <div className="mpc-scroll">
            {choices.map((c, i) => (
              <Fragment key={c.key}>
                {/* ACP presets sit under their own heading so the column shows their names, not a repeated prefix. */}
                {c.preset !== undefined && choices[i - 1]?.preset === undefined && <div className="mpc-group">{harnessShort('acp')}</div>}
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={c.current}
                  aria-label={c.label}
                  data-mpc-item=""
                  className={`mpc-row${c.current ? ' on' : ''}`}
                  // One tab stop per column; the arrow keys move within it. The current row stays
                  // focusable so they can land on it.
                  tabIndex={c.current ? 0 : -1}
                  disabled={c.disabled && !c.current}
                  title={[c.label, c.description, c.hint].filter(Boolean).join(' — ')}
                  onClick={() => {
                    if (c.current) return;
                    close();
                    switchSessionHarness(session, c.harness, toast, undefined, c.acpAgent);
                  }}
                >
                  <span className="mpc-row-name">{c.preset ?? c.label}</span>
                  {c.current ? <Icon name="chevronRight" size={12} /> : c.hint && <span className="mpc-hint">{c.hint}</span>}
                </button>
              </Fragment>
            ))}
            {availabilityError && (
              <button type="button" role="menuitem" data-mpc-item="" tabIndex={-1} className="mpc-row" onClick={() => { close(); void refreshAvailability(); }}>
                <span className="mpc-row-name">Could not check harnesses — retry</span>
              </button>
            )}
          </div>
          {reason && <div className="mpc-note">{reason}</div>}
        </div>
        <ModelColumn
          session={session}
          models={models}
          loading={loading}
          error={error}
          current={current}
          emptyText={emptyText}
          onSelect={onSelect}
          onSelectCustom={onSelectCustom}
        />
        <div className="mpc-col mpc-col-side" data-mpc-col="">
          <div role="group" aria-label="Reasoning effort" className="mpc-effort">
            <div className="mpc-head row gap6">
              <span>Effort</span>
              <span className="spacer" />
              {effortSupported && !effort && effortLevels.length > 0 && <span className="mpc-head-hint">Default</span>}
            </div>
            <div className="mpc-scroll">
              {!effortSupported && <div className="mpc-note">{HARNESS_BY_ID[session.config.harness].name} does not take a reasoning effort.</div>}
              {scale.map(({ level, supported }) => (
                <button
                  key={level}
                  type="button"
                  role="menuitemradio"
                  aria-checked={effort === level && supported}
                  data-mpc-item=""
                  tabIndex={level === effortStop ? 0 : -1}
                  className={`mpc-row${effort === level && supported ? ' on' : ''}`}
                  disabled={!supported}
                  title={supported ? undefined : 'This model does not take this level'}
                  onClick={() => onEffort(level)}
                >
                  <span className="mpc-row-name">{level}</span>
                  {effort === level && supported && <Icon name="check" size={13} />}
                </button>
              ))}
              {effortSupported && !effortLevels.length && <div className="mpc-note">{noEffortNote}</div>}
            </div>
          </div>
          <FastModeSwitch key={session.id} session={session} />
          {currentInfo?.pricing && (
            <div className="mpc-price">${currentInfo.pricing.input} in · ${currentInfo.pricing.output} out / 1M</div>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Opens above the pill when there is room for a usable panel (or more room than below, as in the
 * upper pane of a vertical split), and caps its height to that room so it never leaves the window.
 */
function usePlacement(ref: RefObject<HTMLDivElement | null>): { side: 'above' | 'below'; room: number } {
  const [place, setPlace] = useState<{ side: 'above' | 'below'; room: number }>({ side: 'above', room: PANEL_HEIGHT });
  useLayoutEffect(() => {
    const measure = () => {
      const pill = ref.current?.closest('.dropdown')?.querySelector('.pill');
      if (!pill) return;
      const r = pill.getBoundingClientRect();
      const above = r.top - EDGE;
      const below = window.innerHeight - r.bottom - EDGE;
      const side = above >= Math.min(PANEL_HEIGHT, MIN_ROOM) || above >= below ? 'above' : 'below';
      setPlace({ side, room: Math.max(0, Math.round(side === 'above' ? above : below)) });
    };
    measure();
    window.addEventListener('resize', measure);
    // The pill moves without a window resize when its pane splits or resizes under the open panel.
    // Watch the pane: a vertical split moves the composer without resizing it.
    const pane = ref.current?.closest('.pane') ?? ref.current?.closest('.composer');
    const observer = pane && typeof ResizeObserver !== 'undefined' ? resizeObserver('modelMenu', measure) : undefined;
    if (pane) observer?.observe(pane);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [ref]);
  return place;
}

/**
 * The harness's levels in order. A level the model does not take stays visible but disabled, and a
 * model that takes none shows them all disabled beside the note saying so.
 */
function effortScale(session: SessionMeta, offered: SessionControlOption<EffortLevel>[]): { level: EffortLevel; supported: boolean }[] {
  const supported = new Set(offered.map((o) => o.value));
  const harnessLevels: readonly EffortLevel[] = HARNESS_BY_ID[session.config.harness].capabilities.effortLevels ?? EFFORT_LEVELS;
  return EFFORT_LEVELS.filter((level) => harnessLevels.includes(level) || supported.has(level)).map((level) => ({ level, supported: supported.has(level) }));
}

function ModelColumn({
  session,
  models,
  loading,
  error,
  current,
  emptyText,
  onSelect,
  onSelectCustom
}: {
  session: SessionMeta;
  models: ModelInfo[];
  loading: boolean;
  error?: string;
  current?: ModelRef;
  emptyText: string;
  onSelect: (m: ModelInfo) => void;
  onSelectCustom: (id: string) => void;
}) {
  const saved = useStore((s) => s.settings?.favoriteModels ?? NO_FAVORITES);
  const refreshModelCatalog = useStore((s) => s.refreshModelCatalog);
  const toast = useStore((s) => s.toast);
  const canRefreshModels = useCanInvoke('harness:models') && HARNESS_BY_ID[session.config.harness].capabilities.modelSource !== 'acp-config';
  const [refreshing, setRefreshing] = useState(false);
  // Starring writes the whole list, so quick stars must build on each other rather than on the list
  // the last settings push delivered. The latest written list stands in until that write settles:
  // main pushes the saved settings before it answers, so by then `saved` already holds it. Pushes of
  // earlier writes arriving in between never replace it.
  const [pending, setPending] = useState<ModelRef[]>();
  const latestWrite = useRef(0);
  const favorites = pending ?? saved;
  // A remote shell cannot write app settings, so it shows favourites read-only (no stars).
  const canFavorite = useCanInvoke('settings:update');
  const [query, setQuery] = useState('');
  const typed = query.trim();
  const needle = typed.toLowerCase();

  const isFav = (m: ModelInfo) => favorites.some((f) => sameModel(m, f));
  const groups = useMemo(() => {
    const match = (m: ModelInfo) => !needle || modelName(m.provider, m.id).toLowerCase().includes(needle) || m.displayName.toLowerCase().includes(needle);
    const out: [string, ModelInfo[]][] = [];
    // A current model the catalog no longer lists leads as a bare row so the selection stays visible.
    if (current && !needle && !models.some((m) => sameModel(m, current))) out.push(['Current', [{ id: current.model, provider: current.provider, displayName: current.model }]]);
    const fav = models.filter((m) => isFav(m) && match(m));
    if (fav.length) out.push(['Favourites', fav]);
    const byProvider = new Map<string, ModelInfo[]>();
    for (const m of models) if (!fav.includes(m) && match(m)) byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m]);
    return [...out, ...byProvider.entries()];
  }, [models, favorites, current, needle]);
  // A full `provider/model` beats a bare id that happens to read the same (an aggregator's `openai/…`).
  const exact = models.find((m) => modelName(m.provider, m.id).toLowerCase() === needle) ?? models.find((m) => m.id.toLowerCase() === needle);
  // Offer the typed id only when it is not already a listed model, so an exact match stays a click.
  const showCustom = typed.length > 0 && !exact;
  const rows = groups.flatMap(([, list]) => list);
  const stop = rows.find((m) => sameModel(m, current)) ?? rows[0];

  const toggleFavorite = (m: ModelInfo) => {
    const next = isFav(m) ? favorites.filter((f) => !sameModel(m, f)) : [...favorites, { provider: m.provider, model: m.id }];
    const write = ++latestWrite.current;
    setPending(next);
    const settle = () => { if (write === latestWrite.current) setPending(undefined); };
    invoke('settings:update', { favoriteModels: next }).then(settle, (e: unknown) => {
      // A refused write produces no push; dropping the stand-in shows what is actually saved.
      settle();
      toast(`Could not update favourites: ${e instanceof Error ? e.message : String(e)}`, 'error');
    });
  };

  return (
    <div className="mpc-col mpc-col-model" role="group" aria-label="Models" data-mpc-col="">
      <div className="mpc-search">
        <Icon name="search" size={12} />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search models"
          aria-label="Search models"
          spellCheck={false}
          data-menu-autofocus=""
          onKeyDown={(e) => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            // An id typed in full picks that model even when a longer one sorts first.
            const pick = exact ?? rows[0];
            if (pick) { if (!sameModel(pick, current)) onSelect(pick); }
            else if (showCustom) onSelectCustom(typed);
          }}
        />
        {query && (
          <button type="button" className="mpc-clear" tabIndex={-1} onClick={() => setQuery('')} aria-label="Clear search">
            <Icon name="x" size={12} />
          </button>
        )}
        {canRefreshModels && (
          <button
            type="button"
            className="mpc-clear"
            tabIndex={-1}
            disabled={refreshing || loading}
            aria-label="Refresh models"
            title="Refresh model catalog"
            onClick={() => {
              setRefreshing(true);
              const { harness, piRuntime } = session.config;
              void refreshModelCatalog(harness, { refresh: true, ...(piRuntime === 'sdk' ? { piRuntime } : {}) })
                .finally(() => setRefreshing(false));
            }}
          >
            {refreshing ? <Spinner size={11} /> : <Icon name="refresh" size={12} />}
          </button>
        )}
      </div>
      <div className="mpc-scroll">
        {loading && <div className="mpc-note row gap6"><Spinner size={11} /> Loading models…</div>}
        {error && <div className="mpc-note">{error}</div>}
        {!loading && !error && !rows.length && !showCustom && <div className="mpc-note">{needle ? `No models match “${typed}”.` : emptyText}</div>}
        {showCustom && (
          <button type="button" role="menuitem" data-mpc-item="" tabIndex={stop ? -1 : 0} className="mpc-row" onClick={() => onSelectCustom(typed)}>
            <span className="mpc-row-name">Use “{typed}”</span>
          </button>
        )}
        {groups.map(([group, list]) => (
          <div key={group}>
            <div className="mpc-group">{group}</div>
            {list.map((m) => {
              const on = sameModel(m, current);
              const fav = isFav(m);
              const name = modelName(m.provider, m.id);
              const context = m.contextWindow && m.contextWindow > 0 && Number.isFinite(m.contextWindow) ? fmtTokens(m.contextWindow) : undefined;
              // A catalog's own label is a hint, not the name: hand-added models carry their id as the label.
              const vendor = m.displayName && m.displayName !== m.id ? m.displayName : undefined;
              const detail = [name, vendor, `Context ${context ?? 'unknown'}`, m.pricing && `$${m.pricing.input}/$${m.pricing.output}`].filter(Boolean).join(' · ');
              return (
                <div key={`${m.provider}::${m.id}`} className={`mpc-model${on ? ' on' : ''}`}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={on}
                    data-mpc-item=""
                    tabIndex={m === stop ? 0 : -1}
                    className={`mpc-row${on ? ' on' : ''}`}
                    // Named by the model alone; the tooltip (its description) carries label, context and price.
                    aria-label={name}
                    title={detail}
                    onClick={() => { if (!on) onSelect(m); }}
                  >
                    <span className="mpc-row-name">{name}</span>
                    <span className="mpc-hint">{context ?? '—'}</span>
                  </button>
                  {canFavorite && (
                    <button
                      type="button"
                      className={`mpc-star${fav ? ' fav' : ''}`}
                      aria-label={fav ? `Remove ${name} from favourites` : `Add ${name} to favourites`}
                      title={fav ? 'Remove from favourites' : 'Add to favourites'}
                      onClick={() => toggleFavorite(m)}
                    >
                      <Icon name="star" size={12} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Arrow keys move within a column and across columns. Handled keys are marked so the Dropdown's
 * flat list navigation leaves them alone; Escape keeps its usual meaning.
 */
function navigate(e: KeyboardEvent<HTMLDivElement>) {
  const panel = e.currentTarget;
  const active = document.activeElement as HTMLElement | null;
  const cols = [...panel.querySelectorAll<HTMLElement>('[data-mpc-col]')];
  const col = cols.find((c) => c.contains(active));
  if (!col || !active) return;
  const items = [...col.querySelectorAll<HTMLElement>(ITEM)];
  const search = col.querySelector<HTMLInputElement>('.mpc-search input');
  const at = items.indexOf(active);
  const focus = (el: HTMLElement | null | undefined) => {
    // A key that lands nowhere is still ours, so the Dropdown does not jump to another column.
    e.preventDefault();
    el?.focus();
  };
  const inSearch = active === search;
  // In the search box Left/Right move the caret, and leave the column only from its ends.
  const caretAtEdge = (key: string) => !search || search.selectionStart !== search.selectionEnd
    ? false
    : key === 'ArrowLeft' ? search.selectionStart === 0 : search.selectionEnd === search.value.length;
  if (e.key === 'ArrowDown') focus(inSearch ? items[0] : items[at + 1] ?? items[at]);
  else if (e.key === 'ArrowUp') focus(at > 0 ? items[at - 1] : search ?? items[0]);
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    // Shift+Arrow extends a text selection in the search box.
    if (inSearch && (e.shiftKey || !caretAtEdge(e.key))) return;
    const next = cols[cols.indexOf(col) + (e.key === 'ArrowLeft' ? -1 : 1)];
    if (next) focus(next.querySelector<HTMLElement>(`${ITEM}[aria-checked="true"]`) ?? next.querySelector<HTMLElement>(ITEM) ?? next.querySelector<HTMLElement>('.mpc-search input'));
  }
  else if (inSearch) return;
  else if (e.key === 'Home') focus(items[0]);
  else if (e.key === 'End') focus(items[items.length - 1]);
}
