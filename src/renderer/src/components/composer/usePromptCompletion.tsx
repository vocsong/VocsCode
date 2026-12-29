import React, { useEffect, useId, useRef, useState } from 'react';
import { resizeObserver } from '../../resize-observer';
import { slashEntries, type SlashEntry } from '../../../../shared/harness-commands';
import type { SharedSkillInfo } from '../../../../shared/shared-skills';
import { invoke } from '../../api';
import { MentionPopover, SlashPopover, type MentionState, type SlashState } from './ComposerPopovers';

type SearchScope = { sessionId: string } | { projectRoot: string };

type Options = Omit<Parameters<typeof slashEntries>[0], 'query'> & {
  text: string;
  setText: (text: string) => void;
  onPickShared: (skill: SharedSkillInfo) => void;
  offerShared: boolean;
  listShared: boolean;
  searchScope?: SearchScope;
  harnessName: string;
  harnessNote: string | null;
  showEmptySlashNote?: boolean;
};

function fitPrompt(el: HTMLTextAreaElement, maxHeight: number) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, maxHeight) + 'px';
}

export function usePromptSize(ref: React.RefObject<HTMLTextAreaElement | null>, text: string, maxHeight: number) {
  useEffect(() => {
    if (ref.current) fitPrompt(ref.current, maxHeight);
  }, [ref, text, maxHeight]);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const observer = resizeObserver('promptCompletion', () => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fitPrompt(el, maxHeight);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, maxHeight]);
}

/** Completion owns only editing and navigation; the two surfaces decide what a submit means. */
export function usePromptCompletion(ref: React.RefObject<HTMLTextAreaElement | null>, options: Options) {
  const { text, setText, onPickShared, offerShared, listShared, searchScope, harnessName, harnessNote, app, harness } = options;
  const [mention, setMention] = useState<Pick<MentionState, 'query' | 'start'> | null>(null);
  const [search, setSearch] = useState<{ scope: string; query: string; results: string[]; error: boolean } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [slash, setSlash] = useState<SlashState | null>(null);
  const [sharedSkills, setSharedSkills] = useState<SharedSkillInfo[]>([]);
  const [sharedUnavailable, setSharedUnavailable] = useState(false);
  const [sharedIndex, setSharedIndex] = useState(0);
  const [dismissedSharedDraft, setDismissedSharedDraft] = useState<string | null>(null);
  const sharedListId = useId();
  const slashRef = useRef<HTMLDivElement>(null);
  const sharedRef = useRef<HTMLDivElement>(null);
  const sessionId = searchScope && 'sessionId' in searchScope ? searchScope.sessionId : undefined;
  const projectRoot = searchScope && 'projectRoot' in searchScope ? searchScope.projectRoot : undefined;
  const scope = sessionId ? `session:${sessionId}` : projectRoot ? `project:${projectRoot}` : '';
  const query = mention?.query;

  useEffect(() => {
    setSearch(null);
    setMentionIndex(0);
    if (query === undefined || !scope) return;
    let alive = true;
    const timer = setTimeout(() => {
      const request = sessionId ? invoke('fs:search', { sessionId, query, limit: 12 })
        : projectRoot ? invoke('fs:searchProject', { projectRoot, query, limit: 12 }) : Promise.resolve([]);
      void request.then((results) => {
        if (alive) setSearch({ scope, query, results, error: false });
      }).catch(() => {
        if (alive) setSearch({ scope, query, results: [], error: true });
      });
    }, 150);
    return () => { alive = false; clearTimeout(timer); };
  }, [scope, query, sessionId, projectRoot]);

  const currentSearch = search?.scope === scope && search.query === query ? search : null;
  const mentionState = mention && currentSearch ? { ...mention, results: currentSearch.results, index: mentionIndex } : null;
  // Native /skill:name and //skill never enter the Shared skill namespace.
  const sharedQuery = dismissedSharedDraft === text ? undefined : /^\/skill[ \t]+([a-z0-9-]*)$/.exec(text)?.[1];
  const suggestShared = offerShared && sharedQuery !== undefined;
  useEffect(() => {
    setSharedSkills([]);
    setSharedUnavailable(false);
    if (!suggestShared) return;
    let alive = true;
    void invoke('sharedSkills:list', undefined).then((list) => {
      if (alive) setSharedSkills(list.filter((skill) => skill.reviewed));
    }).catch(() => {
      if (alive) setSharedUnavailable(true);
    });
    return () => { alive = false; };
  }, [suggestShared, sessionId]);
  const sharedMatches = suggestShared ? sharedSkills.filter((skill) => skill.name.startsWith(sharedQuery))
    .sort((a, b) => a.name.localeCompare(b.name)).slice(0, 12) : [];
  const sharedActiveIndex = sharedIndex < sharedMatches.length ? sharedIndex : 0;
  const sharedActive = sharedMatches[sharedActiveIndex];
  const slashMatches = slash ? slashEntries({ ...options, query: slash.query })
    .filter((row) => listShared || row.source !== 'app' || row.insert !== 'skill') : [];
  const slashNote = slashMatches.length || options.showEmptySlashNote ? harnessNote : null;
  const slashIndex = slash && slash.index < slashMatches.length ? slash.index : 0;
  useEffect(() => {
    sharedRef.current?.querySelector<HTMLElement>('.popover-item.active')?.scrollIntoView?.({ block: 'nearest' });
  }, [sharedActive?.name]);
  useEffect(() => {
    slashRef.current?.querySelector<HTMLElement>('.popover-item.active')?.scrollIntoView?.({ block: 'nearest' });
  }, [slashIndex, slash?.query]);

  const clear = () => { setMention(null); setSlash(null); };
  const pickShared = (skill: SharedSkillInfo) => {
    onPickShared(skill);
    clear();
    ref.current?.focus();
  };
  const pickSlash = (entry: SlashEntry) => {
    setText(`/${entry.insert} `);
    clear();
    ref.current?.focus();
  };
  const pickMention = (file: string) => {
    if (!mention) return;
    const before = text.slice(0, mention.start);
    const after = text.slice(mention.start + 1 + mention.query.length);
    const inserted = `${before}@${file} `;
    setText(inserted + after);
    setMention(null);
    requestAnimationFrame(() => {
      ref.current?.focus();
      ref.current?.setSelectionRange(inserted.length, inserted.length);
    });
  };
  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    setText(value);
    setSharedIndex(0);
    setDismissedSharedDraft(null);
    const pos = e.target.selectionStart;
    const at = /(?:^|\s)@([\w./\\-]*)$/.exec(value.slice(0, pos))?.[1];
    setMention(at !== undefined ? { query: at, start: pos - at.length - 1 } : null);
    // Harness names carry `-`, `:` and `.` (`security-review`, `skill:pdf`, `plugin:deploy`).
    const command = /^\/([\w:.-]*)$/.exec(value)?.[1];
    setSlash(command !== undefined ? { query: command, index: 0 } : null);
  };

  const handleKey = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (e.nativeEvent.isComposing) return false;
    if (e.key === 'Escape' && (sharedActive || mentionState?.results.length || currentSearch?.error || slashMatches.length || (slash && slashNote))) {
      e.preventDefault();
      if (sharedActive) setDismissedSharedDraft(text);
      clear();
      return true;
    }
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    const move = (index: number, length: number) => (index + step + length) % length;
    if (sharedActive) {
      if (step) setSharedIndex(move(sharedActiveIndex, sharedMatches.length));
      else if (e.key === 'Tab' || (e.key === 'Enter' && sharedQuery !== sharedActive.name)) pickShared(sharedActive);
      else return false;
    } else if (mentionState?.results.length) {
      const file = mentionState.results[mentionIndex];
      if (step) setMentionIndex(move(mentionIndex, mentionState.results.length));
      else if (file !== undefined && (e.key === 'Tab' || e.key === 'Enter')) pickMention(file);
      else return false;
    } else if (slash && slashMatches.length) {
      const entry = slashMatches[slashIndex];
      const q = slash.query.toLowerCase();
      // Enter on a partial command picks it; a complete command goes through the submit handler.
      const complete = app.some((c) => c.name === q) ||
        harness.some((c) => c.name.toLowerCase() === q || c.aliases?.some((a) => a.toLowerCase() === q));
      if (step) setSlash({ ...slash, index: move(slashIndex, slashMatches.length) });
      else if (entry && (e.key === 'Tab' || (e.key === 'Enter' && !complete))) pickSlash(entry);
      else return false;
    } else return false;
    e.preventDefault();
    return true;
  };

  return {
    clear, handleKey, slashOpen: slash !== null,
    textareaProps: {
      onChange,
      onBlur: () => { if (suggestShared) setDismissedSharedDraft(text); clear(); },
      onFocus: () => setDismissedSharedDraft(null),
      'aria-autocomplete': suggestShared ? 'list' as const : undefined,
      'aria-controls': sharedActive ? sharedListId : undefined,
      'aria-activedescendant': sharedActive ? `${sharedListId}-${sharedActiveIndex}` : undefined
    },
    popovers: <>
      <MentionPopover mention={mentionState} mentionError={currentSearch?.error ? 'Search unavailable' : null} onPick={pickMention} />
      <SlashPopover slash={slash ? { ...slash, index: slashIndex } : null} slashMatches={slashMatches} harnessName={harnessName} harnessNote={slashNote} popoverRef={slashRef} onPick={pickSlash} />
      {suggestShared && sharedUnavailable && <div className="popover slash-note muted small" role="status">Could not load Shared skill suggestions. You can still type the name.</div>}
      {sharedActive && (
        <div id={sharedListId} ref={sharedRef} className="popover slash-popover" role="listbox" aria-label="Shared skills">
          <div className="slash-section" role="presentation">Shared skills</div>
          {sharedMatches.map((skill, i) => (
            <button key={skill.name} id={`${sharedListId}-${i}`} type="button" tabIndex={-1} role="option" aria-selected={i === sharedActiveIndex}
              className={`popover-item slash-item ${i === sharedActiveIndex ? 'active' : ''}`}
              onPointerDown={(e) => e.preventDefault()} onClick={() => pickShared(skill)}>
              <span className="mono slash-name">{skill.name}</span>
              <span className="spacer" />
              <span className="muted small slash-desc">{skill.description}</span>
            </button>
          ))}
        </div>
      )}
    </>
  };
}
