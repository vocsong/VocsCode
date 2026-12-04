/**
 * The composer's model panel: Harness → Model → Effort, read left to right like a column browser,
 * with the current path as a breadcrumb. Model, effort and Fast changes keep the panel open so all
 * three can be set together; switching harness closes it, because the catalog belongs to the harness.
 */
import { Fragment, useMemo, useState, type KeyboardEvent } from 'react';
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

  return (
    <div className="model-panel" onKeyDown={navigate}>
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
                  // The current row stays focusable so arrow keys can land on it.
                  disabled={c.disabled && !c.current}
                  title={c.hint ? `${c.label} — ${c.hint}` : c.label}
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
              <button type="button" role="menuitem" data-mpc-item="" className="mpc-row" onClick={() => { close(); void refreshAvailability(); }}>
                <span className="mpc-row-name">Could not check harnesses — retry</span>
              </button>
            )}
          </div>
          {reason && <div className="mpc-note">{reason}</div>}
        </div>
        <ModelColumn
          models={models}
          loading={loading}
          error={error}
          current={current}
          emptyText={emptyText}
          onSelect={onSelect}
          onSubmit={(pick) => {
            close();
            pick();
          }}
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
              {!effortSupported ? (
                <div className="mpc-note">{HARNESS_BY_ID[session.config.harness].name} does not take a reasoning effort.</div>
              ) : !effortLevels.length ? (
                <div className="mpc-note">{noEffortNote}</div>
              ) : (
                effortScale(session, effortLevels).map(({ level, supported }) => (
                  <button
                    key={level}
                    type="button"
                    role="menuitemradio"
                    aria-checked={effort === level}
                    data-mpc-item=""
                    className={`mpc-row${effort === level ? ' on' : ''}`}
                    disabled={!supported}
                    title={supported ? undefined : 'This model does not take this level'}
                    onClick={() => onEffort(level)}
                  >
                    <span className="mpc-row-name">{level}</span>
                    {effort === level && <Icon name="check" size={13} />}
                  </button>
                ))
              )}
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

/** The harness's levels in order; a level the model does not take stays visible but disabled. */
function effortScale(session: SessionMeta, offered: SessionControlOption<EffortLevel>[]): { level: EffortLevel; supported: boolean }[] {
  const supported = new Set(offered.map((o) => o.value));
  const harnessLevels: readonly EffortLevel[] = HARNESS_BY_ID[session.config.harness].capabilities.effortLevels ?? EFFORT_LEVELS;
  return EFFORT_LEVELS.filter((level) => harnessLevels.includes(level) || supported.has(level)).map((level) => ({ level, supported: supported.has(level) }));
}

function ModelColumn({
  models,
  loading,
  error,
  current,
  emptyText,
  onSelect,
  onSubmit,
  onSelectCustom
}: {
  models: ModelInfo[];
  loading: boolean;
  error?: string;
  current?: ModelRef;
  emptyText: string;
  onSelect: (m: ModelInfo) => void;
  /** Enter in the search box picks and closes, like a command palette. */
  onSubmit: (pick: () => void) => void;
  onSelectCustom: (id: string) => void;
}) {
  const favorites = useStore((s) => s.settings?.favoriteModels ?? NO_FAVORITES);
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
  // Offer the typed id only when it is not already a listed model, so an exact match stays a click.
  const showCustom = typed.length > 0 && !models.some((m) => m.id.toLowerCase() === needle || modelName(m.provider, m.id).toLowerCase() === needle);
  const any = groups.some(([, list]) => list.length > 0);

  const toggleFavorite = (m: ModelInfo) => {
    const next = isFav(m) ? favorites.filter((f) => !sameModel(m, f)) : [...favorites, { provider: m.provider, model: m.id }];
    void invoke('settings:update', { favoriteModels: next });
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
            const first = groups.find(([, list]) => list.length)?.[1][0];
            if (first) onSubmit(() => onSelect(first));
            else if (showCustom) onSubmit(() => onSelectCustom(typed));
          }}
        />
        {query && (
          <button type="button" className="mpc-clear" onClick={() => setQuery('')} aria-label="Clear search">
            <Icon name="x" size={12} />
          </button>
        )}
      </div>
      <div className="mpc-scroll">
        {loading && <div className="mpc-note row gap6"><Spinner size={11} /> Loading models…</div>}
        {error && <div className="mpc-note">{error}</div>}
        {!loading && !error && !any && !showCustom && <div className="mpc-note">{needle ? `No models match “${typed}”.` : emptyText}</div>}
        {showCustom && (
          <button type="button" role="menuitem" data-mpc-item="" className="mpc-row" onClick={() => onSelectCustom(typed)}>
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
              const detail = [name, vendor, context && `Context ${context}`, m.pricing && `$${m.pricing.input}/$${m.pricing.output}`].filter(Boolean).join(' · ');
              return (
                <div key={`${m.provider}::${m.id}`} className={`mpc-model${on ? ' on' : ''}`}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={on}
                    data-mpc-item=""
                    className={`mpc-row${on ? ' on' : ''}`}
                    // Named by the model alone; the tooltip (its description) carries label, context and price.
                    aria-label={name}
                    title={detail}
                    onClick={() => { if (!on) onSelect(m); }}
                  >
                    <span className="mpc-row-name">{name}</span>
                    {context && <span className="mpc-hint">{context}</span>}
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
 * flat list navigation leaves them alone; Escape and Tab keep their usual meaning.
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
    if (!el) return;
    e.preventDefault();
    el.focus();
  };
  const inSearch = active === search;
  if (e.key === 'ArrowDown') focus(inSearch ? items[0] : items[at + 1] ?? items[at]);
  else if (e.key === 'ArrowUp') focus(at > 0 ? items[at - 1] : search ?? items[0]);
  else if (inSearch) return;
  else if (e.key === 'Home') focus(items[0]);
  else if (e.key === 'End') focus(items[items.length - 1]);
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const next = cols[cols.indexOf(col) + (e.key === 'ArrowLeft' ? -1 : 1)];
    if (next) focus(next.querySelector<HTMLElement>(`${ITEM}[aria-checked="true"]`) ?? next.querySelector<HTMLElement>(ITEM));
  }
}
