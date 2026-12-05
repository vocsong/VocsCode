/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, can } = vi.hoisted(() => {
  const invoke = vi.fn();
  const can = vi.fn();
  (window as unknown as { harness: unknown }).harness = { platform: 'win32', invoke, can, on: () => () => undefined };
  return { invoke, can };
});

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { SkillPackNotice } from '../src/renderer/src/components/SkillPackControls';
import { SkillsView } from '../src/renderer/src/components/SkillsView';
import { useStore } from '../src/renderer/src/store';
import type { SkillPackStatus } from '../src/shared/skill-pack';
import type { SkillRootInfo } from '../src/shared/types';

const skills = [{ name: 'vfeature', state: 'current' as const }, { name: 'vgrill', state: 'conflict' as const }];
const status = (over: Partial<SkillPackStatus> = {}, codexOn = true): SkillPackStatus => ({
  allowed: true,
  version: 1,
  noticePending: true,
  harnesses: [
    { harness: 'claude', label: 'Claude Agent SDK', enabled: true, available: true, root: 'C:/h/.claude/skills', skills },
    { harness: 'codex', label: 'Codex', enabled: codexOn, available: true, root: 'C:/h/.codex/skills', skills: codexOn ? skills : skills.map((s) => ({ ...s, state: 'missing' as const })) },
    { harness: 'pi', label: 'Pi', enabled: true, available: false, root: 'C:/h/.pi/agent/skills', skills: [] }
  ],
  ...over
});
const roots: SkillRootInfo[] = (['claude', 'codex', 'pi'] as const).map((harness) => ({
  harness, label: harness === 'claude' ? 'Claude Agent SDK' : harness === 'codex' ? 'Codex' : 'Pi', path: `C:/h/${harness}/skills`, display: `~/${harness}/skills`, exists: true,
  skills: harness === 'pi' ? [] : [{ name: 'vfeature', description: 'Feature playbook', path: `C:/h/${harness}/skills/vfeature`, file: `C:/h/${harness}/skills/vfeature/SKILL.md`, mtimeMs: 1 }]
}));
const calls = (channel: string) => invoke.mock.calls.filter(([name]) => name === channel).map(([, input]) => input);

beforeEach(() => {
  can.mockReset().mockReturnValue(true);
  useStore.setState({ view: 'skills', toasts: [] });
  invoke.mockReset().mockImplementation(async (channel: string, input: { enabled?: boolean }) => {
    if (channel === 'skillPack:status') return status();
    if (channel === 'skillPack:dismissNotice') return status({ noticePending: false });
    if (channel === 'skillPack:setEnabled') return status({ noticePending: false }, input.enabled);
    if (channel === 'skills:list') return roots;
    if (channel === 'sharedSkills:list') return [];
    if (channel === 'skills:read') return { content: '# vfeature', truncated: false };
    return undefined;
  });
});
afterEach(cleanup);

describe('playbook skill pack UI', () => {
  it('Manage switches an already-open Skills page to the native library and dismisses the notice once', async () => {
    render(<><SkillsView /><SkillPackNotice /></>);
    const notice = await screen.findByRole('dialog', { name: 'Playbook skills added' });
    expect(notice.textContent).toContain('Claude Agent SDK · 1 of 2 skills');
    expect(notice.textContent).not.toContain('Pi ·'); // not set up, nothing there
    expect(screen.getByRole('tab', { name: 'Shared' }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Manage' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Native & built-in' }).getAttribute('aria-selected')).toBe('true'));
    expect(screen.queryByRole('dialog', { name: 'Playbook skills added' })).toBeNull();
    await waitFor(() => expect(calls('skillPack:dismissNotice')).toHaveLength(1));
  });

  it('shows each harness’s state and turns a harness off through the service', async () => {
    render(<SkillsView />);
    fireEvent.click(screen.getByRole('tab', { name: 'Native & built-in' }));
    await screen.findByText(/1 of 2 installed · 1 name clash \(left alone\)/);
    fireEvent.click(await screen.findByRole('button', { name: /^Codex/ }));
    const codex = await screen.findByRole('checkbox', { name: 'Vocs playbooks for Codex' });
    expect((codex as HTMLInputElement).checked).toBe(true);
    fireEvent.click(codex);
    await waitFor(() => expect(calls('skillPack:setEnabled')).toEqual([{ harness: 'codex', enabled: false }]));
    await screen.findByText(/Off — Vocs Code keeps no playbook skills here/);
    fireEvent.click(await screen.findByRole('button', { name: /^Pi/ }));
    await screen.findByText(/Pi isn't set up on this computer/);
  });

  it('after a failed switch, shows the setting that was actually saved', async () => {
    let saved = true;
    invoke.mockImplementation(async (channel: string) => {
      if (channel === 'skillPack:status') return status({ noticePending: false }, saved);
      if (channel === 'skillPack:setEnabled') {
        saved = false; // persisted before the file work failed
        throw new Error('EBUSY: resource busy');
      }
      if (channel === 'skills:list') return roots;
      if (channel === 'sharedSkills:list') return [];
      return undefined;
    });
    render(<SkillsView />);
    fireEvent.click(screen.getByRole('tab', { name: 'Native & built-in' }));
    fireEvent.click(await screen.findByRole('button', { name: /^Codex/ }));
    const codex = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Vocs playbooks for Codex' });
    expect(codex.checked).toBe(true);
    fireEvent.click(codex);
    await waitFor(() => expect(useStore.getState().toasts.at(-1)?.text).toContain('EBUSY'));
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Vocs playbooks for Codex' }).checked).toBe(false));
  });

  it('keeps a harness tab clicked the moment the list appears', async () => {
    // A loaded machine can deliver the click after the list renders but before the default-tab
    // effect runs; the effect must not then put the first harness back.
    const { container } = render(<SkillsView />);
    let clicked = false;
    const clickCodexOnSight = new MutationObserver(() => {
      const codexTab = [...container.querySelectorAll<HTMLButtonElement>('.skills-library-panel button.atab')].find((b) => b.textContent?.startsWith('Codex'));
      if (clicked || !codexTab) return;
      clicked = true;
      fireEvent.click(codexTab);
    });
    clickCodexOnSight.observe(container, { childList: true, subtree: true });
    fireEvent.click(screen.getByRole('tab', { name: 'Native & built-in' }));
    await waitFor(() => expect(clicked).toBe(true));
    clickCodexOnSight.disconnect();
    expect(await screen.findByRole('checkbox', { name: 'Vocs playbooks for Codex' })).toBeTruthy();
    expect([...container.querySelectorAll('.skills-library-panel button.atab.active')].map((b) => b.textContent)).toEqual(['Codex1']);
    expect(screen.queryByRole('checkbox', { name: 'Vocs playbooks for Claude Agent SDK' })).toBeNull();
  });
});
