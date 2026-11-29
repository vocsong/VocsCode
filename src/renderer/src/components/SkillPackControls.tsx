/** The bundled v* playbook skills: the per-harness switch on the Skills page and the one-time notice. */
import React, { useCallback, useEffect, useState } from 'react';
import type { SkillPackHarnessStatus, SkillPackStatus } from '../../../shared/skill-pack';
import type { SkillHarness } from '../../../shared/types';
import { invoke } from '../api';
import { useStore } from '../store';
import { Button, Icon, Toggle } from './ui';

/**
 * Lets the notice's "Manage" open the Skills page on the native library rather than Shared: a page
 * that mounts reads the pending value, and one that is already open hears the event.
 */
let pendingLibrary: 'native' | null = null;
export const SKILLS_LIBRARY_EVENT = 'vocs:skills-library';
export function takePendingSkillsLibrary(): 'native' | null {
  const next = pendingLibrary;
  pendingLibrary = null;
  return next;
}
function openNativeLibrary(): void {
  pendingLibrary = 'native';
  window.dispatchEvent(new CustomEvent(SKILLS_LIBRARY_EVENT, { detail: 'native' }));
}

function summary(h: SkillPackHarnessStatus, allowed: boolean): string {
  if (!allowed) return 'Sync is off for this profile.';
  if (!h.available) return `${h.label} isn't set up on this computer — nothing is written until it is.`;
  if (!h.enabled) return 'Off — Vocs Code keeps no playbook skills here.';
  const count = (state: string) => h.skills.filter((s) => s.state === state).length;
  const parts = [`${count('current')} of ${h.skills.length} installed`];
  if (count('modified')) parts.push(`${count('modified')} edited (kept as is)`);
  if (count('conflict')) parts.push(`${count('conflict')} name clash (left alone)`);
  if (count('removed')) parts.push(`${count('removed')} deleted (not reinstalled)`);
  if (count('outdated') || count('missing')) parts.push(`${count('outdated') + count('missing')} pending`);
  return parts.join(' · ');
}

/** Per-harness switch shown above that harness's skill list on Skills → Native & built-in. */
export function SkillPackSwitch({ harness, onChanged }: { harness: SkillHarness; onChanged: () => void }) {
  const toast = useStore((s) => s.toast);
  const [status, setStatus] = useState<SkillPackStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void invoke('skillPack:status', undefined).then((s) => alive && setStatus(s)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const h = status?.harnesses.find((x) => x.harness === harness);
  if (!status || !h) return null;

  const change = async (enabled: boolean) => {
    setBusy(true);
    try {
      setStatus(await invoke('skillPack:setEnabled', { harness, enabled }));
      onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), 'error');
      // The switch may have been saved before the file work failed: show what is actually there.
      setStatus(await invoke('skillPack:status', undefined).catch(() => status));
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="skill-pack" data-testid={`skill-pack-${harness}`}>
      <Toggle checked={h.enabled} disabled={busy || !status.allowed} onChange={(v) => void change(v)} ariaLabel={`Vocs playbooks for ${h.label}`} />
      <div className="skill-pack-text">
        <span className="skill-pack-title">Vocs playbooks</span>
        <span className="muted small">{summary(h, status.allowed)}</span>
      </div>
    </div>
  );
}

/** One-time notice after the first install: what was added, where, and that edits are never overwritten. */
export function SkillPackNotice() {
  const setView = useStore((s) => s.setView);
  const [status, setStatus] = useState<SkillPackStatus | null>(null);

  useEffect(() => {
    let alive = true;
    void invoke('skillPack:status', undefined).then((s) => alive && setStatus(s)).catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const dismiss = useCallback(async () => {
    setStatus(null);
    await invoke('skillPack:dismissNotice', undefined).catch(() => undefined);
  }, []);

  if (!status?.noticePending) return null;
  const where = status.harnesses.filter((h) => h.enabled && h.skills.some((s) => s.state === 'current'));
  return (
    <div className="skill-pack-notice" role="dialog" aria-label="Playbook skills added">
      <div className="skill-pack-notice-head">
        <Icon name="puzzle" size={14} /> <strong>Playbook skills added</strong>
      </div>
      <p>
        Vocs Code now keeps its v* playbooks — <span className="mono">/vfeature</span>, <span className="mono">/vbugfix</span>,{' '}
        <span className="mono">/vredesign</span>, <span className="mono">/vrefactor</span> and their helpers — in these skill folders:
      </p>
      <ul>
        {where.map((h) => (
          <li key={h.harness}>
            {h.label} · {h.skills.filter((s) => s.state === 'current').length} of {h.skills.length} skills <span className="mono muted">{h.root}</span>
          </li>
        ))}
      </ul>
      <p className="muted small">A skill folder you made yourself is never changed, and a copy you edit is never overwritten. Turn them off per harness on the Skills page.</p>
      <div className="skill-pack-notice-actions">
        <Button
          size="sm"
          onClick={() => {
            openNativeLibrary();
            setView('skills');
            void dismiss();
          }}
        >
          Manage
        </Button>
        <Button size="sm" variant="primary" onClick={() => void dismiss()}>
          Got it
        </Button>
      </div>
    </div>
  );
}
