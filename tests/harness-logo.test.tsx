/** Regression tests for harness logos replacing colored bubble labels across UI surfaces. */
/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => {
  const invoke = vi.fn();
  (window as unknown as { harness: unknown }).harness = {
    platform: 'win32',
    invoke,
    on: () => () => undefined
  };
  return invoke;
});

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { HARNESSES } from '../src/shared/harness-meta';
import { HarnessPill, SessionTitle } from '../src/renderer/src/components/SessionTitle';
import { SkillsView } from '../src/renderer/src/components/SkillsView';

afterEach(async () => {
  invokeMock.mockReset();
  await act(async () => {
    cleanup();
  });
});

describe('HarnessPill logos', () => {
  it('renders a distinct SVG logo for every harness without bubble pill text styles', () => {
    const { container } = render(
      <div>
        {HARNESSES.map((h) => (
          <HarnessPill key={h.id} harness={h.id} />
        ))}
      </div>
    );
    const pills = [...container.querySelectorAll('.harness-pill')];
    expect(pills).toHaveLength(HARNESSES.length);

    const logoIds = new Set<string>();
    const normalizedMarkups = new Set<string>();
    for (const pill of pills) {
      const harness = pill.getAttribute('data-harness');
      const svg = pill.querySelector(':scope > svg.harness-logo');
      const srLabel = pill.querySelector(':scope > span.harness-pill-label');
      expect(svg, `missing SVG logo for ${harness}`).not.toBeNull();
      expect(svg?.getAttribute('aria-hidden')).toBe('true');
      expect(srLabel?.textContent?.trim().length).toBeGreaterThan(0);

      const logoKey = svg?.getAttribute('data-logo') ?? '';
      expect(logoKey).toBe(harness);
      logoIds.add(logoKey);

      // Strip dynamic useId prefixes so identical shapes would collide.
      const normalized = (svg?.innerHTML ?? '').replace(/id="[^"]+"/g, 'id="X"').replace(/url\(#[^)]+\)/g, 'url(#X)');
      normalizedMarkups.add(normalized);
    }

    expect(logoIds.size).toBe(HARNESSES.length);
    expect(normalizedMarkups.size).toBe(HARNESSES.length);
  });

  it('distinguishes Pi SDK from Pi CLI visually and accessibly', () => {
    const { container } = render(
      <div>
        <HarnessPill harness="pi" piRuntime="cli" />
        <HarnessPill harness="pi" piRuntime="sdk" />
      </div>
    );
    const [cli, sdk] = [...container.querySelectorAll('.harness-pill')];
    expect(cli?.querySelector('svg.harness-logo')?.getAttribute('data-logo')).toBe('pi');
    expect(cli?.querySelector('circle')).toBeNull();
    expect(cli?.textContent).toBe('Pi');

    expect(sdk?.querySelector('svg.harness-logo')?.getAttribute('data-logo')).toBe('pi-sdk');
    expect(sdk?.querySelector('circle')).not.toBeNull();
    expect(sdk?.getAttribute('title')).toBe('Pi SDK');
    expect(sdk?.textContent).toBe('Pi SDK');
  });

  it('keeps unique SVG defs IDs across multiple antigravity and native instances', () => {
    const { container } = render(
      <div>
        <HarnessPill harness="antigravity" />
        <HarnessPill harness="antigravity" />
        <HarnessPill harness="native" />
        <HarnessPill harness="native" />
      </div>
    );
    const ids = [...container.querySelectorAll('defs [id]')].map((el) => el.id);
    expect(ids.length).toBeGreaterThanOrEqual(12);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('falls back cleanly for unknown historical harness ids and preserves ACP preset tooltips', () => {
    const { container } = render(
      <div>
        <HarnessPill harness="acp" acpAgent="dsh" />
        <SessionTitle session={{ title: 'Old session', config: { harness: 'legacy-agent', projectRoot: 'G:/proj/app' } }} />
      </div>
    );
    const acp = container.querySelector('.harness-pill[data-harness="acp"]');
    expect(acp?.getAttribute('title')).toContain('dsh');
    expect(acp?.querySelector('svg.harness-logo')?.getAttribute('data-logo')).toBe('acp');

    const unknown = container.querySelector('.harness-pill[data-harness="legacy-agent"]');
    expect(unknown?.querySelector('svg.harness-logo')?.getAttribute('data-logo')).toBe('unknown');
    expect(unknown?.textContent).toBe('legacy-agent');
  });
});

describe('SkillsView harness logo', () => {
  it('renders the harness logo instead of a colored text badge in the skill preview header', async () => {
    invokeMock.mockImplementation(async (channel: string) => {
      if (channel === 'skills:list') {
        return [
          {
            harness: 'claude',
            label: 'Claude Code',
            path: 'C:/Users/me/.claude/skills',
            display: '~/.claude/skills',
            exists: true,
            skills: [{ name: 'triage', description: 'Triage bugs', path: 'C:/Users/me/.claude/skills/triage', file: 'C:/Users/me/.claude/skills/triage/SKILL.md' }]
          }
        ];
      }
      if (channel === 'skills:read') return { content: '# Triage', truncated: false };
      if (channel === 'skillPack:status') return { allowed: false, version: 1, noticePending: false, harnesses: [] };
      return [];
    });

    const { container } = render(<SkillsView />);
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: 'Native & built-in' }));
    });
    const skillBtn = await screen.findByText('triage');
    await act(async () => {
      fireEvent.click(skillBtn);
    });

    const head = container.querySelector('.skills-preview-head');
    expect(head?.querySelector('.badge')).toBeNull();
    const pill = head?.querySelector('.harness-pill[data-harness="claude"]');
    expect(pill).not.toBeNull();
    expect(pill?.querySelector('svg.harness-logo[data-logo="claude"]')).not.toBeNull();
  });
});
