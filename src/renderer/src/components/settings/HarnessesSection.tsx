/** Settings → Harnesses: every choice New Session offers, what each still needs, and its advanced options. */
import { useEffect, useRef, useState } from 'react';
import { harnessPinned, setupReadiness, type SetupAction } from '../../../../shared/setup-steps';
import type { AcpAgentPreset, AppSettings, HarnessId } from '../../../../shared/types';
import type { InstallableHarnessId } from '../../../../shared/harness-setup';
import { invoke } from '../../api';
import { HARNESS_GROUPS, harnessCardKey, harnessCardSetupName, type HarnessCard } from '../../harness-cards';
import { openSettings } from '../../settings-nav';
import { useStore } from '../../store';
import { takeRequestedHarnessRow } from '../setup/harness-row-request';
import { SetupStepMark } from '../setup/SetupStepMark';
import { useSetupAction } from '../setup/useSetupAction';
import '../setup/setup.css';
import { Badge, Button, Field, Spinner, Toggle } from '../ui';

type Update = (p: Partial<AppSettings>) => void;

export function HarnessesSection({ settings, update }: { settings: AppSettings; update: Update }) {
  const refresh = useStore((s) => s.refreshAvailability);
  const [focus] = useState(() => takeRequestedHarnessRow());
  return (
    <div className="settings-section">
      <h2>Harnesses</h2>
      <p className="muted">Everything you can pick in New Session, and what each one still needs. Fix it here with one click. Paths and runtime choices are under Advanced, for when you manage installs yourself.</p>
      <div className="row gap8"><Button onClick={() => useStore.getState().openOnboarding()}>Setup guide</Button><Button variant="ghost" icon="refresh" onClick={() => void refresh()}>Recheck all</Button></div>
      <div className="harness-auto-update">
        <Toggle
          checked={settings.autoUpdateManagedHarnesses === true}
          onChange={(v) => update({ autoUpdateManagedHarnesses: v })}
          label="Auto-update managed harness CLIs"
        />
        <p className="muted small">Automatically installs newer npm releases for CLIs Vocs Code manages in its own runtime folder. System PATH, bundled, and pinned binaries are left untouched.</p>
      </div>
      <div id="harnesses-installed" className="harness-setup-list">
        {HARNESS_GROUPS.map(({ type, cards }) => (
          <div key={type} className="harness-setup-group" role="group" aria-label={type}>
            <div className="harness-setup-group-label" aria-hidden="true">{type}</div>
            {cards.map((card) => <HarnessSetupRow key={harnessCardKey(card)} card={card} settings={settings} update={update} focused={focus === harnessCardKey(card)} />)}
          </div>
        ))}
      </div>
      <p id="harnesses-config" className="muted small">Runtime paths, bundled-or-system choices and extra arguments are under Advanced on each row.</p>
    </div>
  );
}

function HarnessSetupRow({ card, settings, update, focused }: { card: HarnessCard; settings: AppSettings; update: Update; focused: boolean }) {
  const { descriptor: h } = card;
  const key = harnessCardKey(card);
  const name = harnessCardSetupName(card);
  const av = useStore((s) => s.availability[h.id]);
  const catalog = useStore((s) => s.modelCatalog[key === 'pi-sdk' ? 'pi-sdk' : h.id]);
  const [open, setOpen] = useState(focused);
  // Settings never starts a model probe itself, but reloads a catalog New Session loaded, even if a
  // settings change (such as clearing the Pi SDK path) invalidated it during the fix.
  const loadedCatalog = useRef(false);
  if (catalog) loadedCatalog.current = true;
  const actions = useSetupAction(() => {
    if (loadedCatalog.current) void useStore.getState().refreshModelCatalog(h.id, card.runtime === 'sdk' ? { piRuntime: 'sdk' } : undefined);
  });
  const readiness = setupReadiness({
    harness: h.id, name, sdk: card.runtime === 'sdk', availability: av,
    catalog: catalog && { loading: catalog.loading, count: catalog.models.length, error: catalog.error },
    pinned: card.runtime !== 'sdk' && harnessPinned(settings, h.id), acpCommand: settings.acpAgents?.[0]?.command
  });
  // "Check the path" opens this row's Advanced fields instead of running anything.
  const act = (action: SetupAction) => action.kind === 'path' ? setOpen(true) : void actions.run(action);
  const next = readiness.next;
  const nextAction = next?.action;
  const docsUrl = h.docsUrl;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { if (focused) ref.current?.scrollIntoView?.({ block: 'center' }); }, [focused]);
  const advancedId = `harness-advanced-${key}`;
  return (
    <div ref={ref} className={`harness-setup-row${focused ? ' is-focused' : ''}`} aria-label={`${card.name} (${card.type})`} role="group">
      <div className="harness-setup-line">
        <strong className="harness-setup-name">{card.name}</strong>
        <Badge tone={readiness.tone}>{readiness.summary}</Badge>
        <ol className="harness-setup-steps" aria-label="Setup steps">
          {readiness.steps.map((step) => <li key={step.id} className={`is-${step.state}`} title={step.detail}><SetupStepMark state={step.state} /> {step.title}</li>)}
        </ol>
        <span className="spacer" />
        {nextAction && (
          <Button size="sm" variant="primary" disabled={!!actions.busy} onClick={() => act(nextAction)}>
            {actions.busy === nextAction.kind && <Spinner size={12} />} {nextAction.label}
          </Button>
        )}
        <Button size="sm" variant="ghost" aria-expanded={open} aria-controls={advancedId} onClick={() => setOpen((v) => !v)}>Advanced</Button>
      </div>
      {next && <p className="muted small harness-setup-detail">{next.detail}</p>}
      {actions.busy === 'install' && <p role="status" className="small harness-setup-detail"><Spinner size={12} /> Installing into Vocs Code’s own folder. This can take a few minutes…</p>}
      {actions.problem && <div role="alert" className="callout warn harness-setup-detail">{actions.problem}</div>}
      {actions.notice && <p role="status" className="callout harness-setup-detail">{actions.notice}</p>}
      {!!actions.log && <details className="harness-setup-detail"><summary>Installer output</summary><pre className="setup-log">{actions.log.slice(-16000)}</pre></details>}
      {open && (
        <div id={advancedId} className="harness-setup-advanced">
          <p className="muted small">{h.description}</p>
          <InstalledLine card={card} />
          {h.id === 'acp' && <p className="muted small">Checked for the default preset{settings.acpAgents?.[0] ? `, ${settings.acpAgents[0].name}` : ''}. New Session checks the preset you pick.</p>}
          <AdvancedFields card={card} settings={settings} update={update} installing={actions.busy === 'install'} />
          <div className="row gap8 wrap">
            <Button size="sm" onClick={() => useStore.getState().openOnboarding(h.id)}>Open setup guide</Button>
            <UpdateButton card={card} actions={actions} />
            {docsUrl && <Button size="sm" variant="ghost" icon="external" onClick={() => void invoke('app:openExternal', { url: docsUrl })}>Docs</Button>}
          </div>
        </div>
      )}
    </div>
  );
}

function InstalledLine({ card }: { card: HarnessCard }) {
  const av = useStore((s) => s.availability[card.descriptor.id]);
  if (!av) return null;
  if (card.runtime === 'sdk') {
    const sdk = av.piSdk;
    return <p className="muted small mono">{sdk?.path ? `${sdk.version ? `${sdk.version} · ` : ''}${sdk.path}` : 'No Pi SDK found'}{sdk ? ` · needs ${sdk.required}` : ''}</p>;
  }
  return <p className="muted small mono">{av.version ? `${av.version} · ` : ''}{av.binaryPath ?? av.detail}{av.detail && av.binaryPath ? ` · ${av.detail}` : ''}</p>;
}

const UPDATE_IDS: Partial<Record<HarnessId, InstallableHarnessId>> = { pi: 'pi', claude: 'claude', codex: 'codex', 'codex-exec': 'codex', acp: 'dsh' };

function UpdateButton({ card, actions }: { card: HarnessCard; actions: ReturnType<typeof useSetupAction> }) {
  const id = card.runtime === 'sdk' ? 'pi-sdk' as const : UPDATE_IDS[card.descriptor.id];
  if (!id) return null;
  const label = id === 'pi-sdk' ? 'Reinstall Pi SDK' : id === 'dsh' ? 'Install or update DeepSeek Harness' : `Install or update ${card.descriptor.id === 'pi' ? 'Pi' : card.descriptor.id === 'claude' ? 'Claude Code' : 'Codex'}`;
  return <Button size="sm" disabled={!!actions.busy} onClick={() => void actions.run({ kind: 'install', id, label })}>{actions.busy === 'install' ? <Spinner /> : label}</Button>;
}

function PathField({ settings, update, tool, label, hint }: { settings: AppSettings; update: Update; tool: keyof AppSettings['binaries']; label: string; hint?: string }) {
  const refresh = useStore((s) => s.refreshAvailability);
  return (
    <Field label={label} hint={hint}>
      <input value={settings.binaries[tool] ?? ''} placeholder="Detected automatically" onChange={(e) => update({ binaries: { ...settings.binaries, [tool]: e.target.value } })} onBlur={() => void refresh()} />
    </Field>
  );
}

function AdvancedFields({ card, settings, update, installing }: { card: HarnessCard; settings: AppSettings; update: Update; installing: boolean }) {
  const refresh = useStore((s) => s.refreshAvailability);
  switch (harnessCardKey(card)) {
    case 'claude':
      return <>
        <Field label="Runtime" hint="Both system and bundled runtimes can use Claude Code sign-in. An API key is a separate billing choice.">
          <select value={settings.claude.runtime} onChange={(e) => update({ claude: { ...settings.claude, runtime: e.target.value as AppSettings['claude']['runtime'] } })}>
            <option value="auto">Auto (system first, then bundled)</option>
            <option value="system">System CLI only</option>
            <option value="bundled">Bundled runtime only</option>
          </select>
        </Field>
        <Toggle checked={settings.claude.useProviderKey} onChange={(v) => update({ claude: { ...settings.claude, useProviderKey: v } })} label="Pass the stored Anthropic API key to Anthropic's own endpoint" />
        <p className="muted small">Claude Code runs against any provider that publishes an Anthropic-format endpoint. OpenRouter and DeepSeek do, so once their key is stored their catalogs appear for this harness automatically and the endpoint follows the model you pick. Anything else can be added under Providers with Kind <strong>Anthropic-compatible</strong>. This toggle only affects Anthropic's own endpoint: on sends the stored API key, off keeps the Claude Code login.</p>
        <PathField settings={settings} update={update} tool="claude" label="Claude path" />
      </>;
    case 'codex':
    case 'codex-exec':
      return <>
        <Field label="Runtime" hint="Shared by Codex Exec and Codex App Server.">
          <select value={settings.codex.runtime} onChange={(e) => update({ codex: { ...settings.codex, runtime: e.target.value as AppSettings['codex']['runtime'] } })}>
            <option value="auto">Auto (system first, then bundled)</option>
            <option value="system">System CLI only</option>
            <option value="bundled">Bundled binary only</option>
          </select>
        </Field>
        <PathField settings={settings} update={update} tool="codex" label="Codex path" hint="Shared by Codex Exec and Codex App Server." />
      </>;
    case 'pi':
      return <>
        <PathField settings={settings} update={update} tool="pi" label="Pi path" hint="Used for Pi CLI (RPC), the default for main chat." />
        <Field label="Extra Pi arguments" hint="Pi CLI (RPC) only. Space separated (e.g. --no-skills). Do not put secrets here.">
          <input value={settings.pi.extraArgs.join(' ')} onChange={(e) => update({ pi: { ...settings.pi, extraArgs: e.target.value.split(/\s+/).filter(Boolean) } })} />
        </Field>
      </>;
    case 'pi-sdk':
      return (
        <Field label="Pi SDK path" hint="Optional. Leave blank to use the Pi SDK Vocs Code installs, or your own Pi if it’s a compatible version. An absolute path to a Pi npm package or executable overrides both.">
          <input aria-label="Pi SDK path" placeholder="Detected automatically" disabled={installing} value={settings.pi.sdkPath ?? ''} onChange={(e) => update({ pi: { ...settings.pi, sdkPath: e.target.value } })} onBlur={() => void refresh()} />
        </Field>
      );
    case 'acp':
      return <>
        <PathField settings={settings} update={update} tool="dsh" label="DeepSeek Harness (dsh) path" />
        <PathField settings={settings} update={update} tool="npx" label="npx path" hint="Used by ACP presets that run through npx." />
        <PathField settings={settings} update={update} tool="gemini" label="Gemini CLI path" />
        <div><Button size="sm" variant="ghost" onClick={() => openSettings('acp')}>Manage ACP agents</Button></div>
      </>;
    case 'antigravity':
      return <PathField settings={settings} update={update} tool="agy" label="Antigravity CLI (agy) path" />;
    case 'native':
      return <div><Button size="sm" variant="ghost" onClick={() => openSettings('providers')}>Open Providers &amp; keys</Button></div>;
    default:
      return null;
  }
}

export function AcpAgentsSection({ settings, update }: { settings: AppSettings; update: (p: Partial<AppSettings>) => void }) {
  const [draft, setDraft] = useState<AcpAgentPreset | null>(null);
  const save = (list: AcpAgentPreset[]) => update({ acpAgents: list });
  return (
    <div className="settings-section">
      <h2>ACP agents</h2>
      <p className="muted">Any program speaking the Agent Client Protocol over stdio can be a harness. DeepSeek Harness (dsh) ships a first-class ACP profile; the other presets wrap Claude, Codex, pi and Gemini so you can compare the same agent across harness surfaces.</p>
      {settings.acpAgents.map((a) => (
        <div key={a.id} className="provider-card">
          <div className="provider-head">
            <span className="provider-name">{a.name}</span>
            {a.builtin && <Badge tone="neutral">built-in</Badge>}
            <span className="spacer" />
            <code className="small">{[a.command, ...a.args].join(' ')}</code>
            <Button size="sm" variant="ghost" icon="edit" aria-label={`Edit ${a.name}`} onClick={() => setDraft({ ...a })} />
            {!a.builtin && <Button size="sm" variant="ghost" icon="trash" aria-label={`Remove ${a.name}`} onClick={() => save(settings.acpAgents.filter((x) => x.id !== a.id))} />}
          </div>
          <div className="muted small pad-h">{a.description}</div>
        </div>
      ))}
      {draft ? (
        <div className="provider-card">
          <div className="provider-body">
            <div className="row gap8">
              <input aria-label="Agent ID" placeholder="id" value={draft.id} disabled={!!settings.acpAgents.find((x) => x.id === draft.id && x.builtin)} onChange={(e) => setDraft({ ...draft, id: e.target.value.replace(/[^a-z0-9-]/gi, '').toLowerCase() })} />
              <input aria-label="Agent name" placeholder="Name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </div>
            <div className="row gap8">
              <input aria-label="Agent command" placeholder="command" value={draft.command} onChange={(e) => setDraft({ ...draft, command: e.target.value })} />
              <input aria-label="Agent arguments" placeholder="args (space separated)" value={draft.args.join(' ')} onChange={(e) => setDraft({ ...draft, args: e.target.value.split(/\s+/).filter(Boolean) })} />
            </div>
            <input aria-label="Agent description" placeholder="Description" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            <div className="row gap8">
              <Button
                variant="primary"
                size="sm"
                disabled={!draft.id || !draft.command}
                onClick={() => {
                  const exists = settings.acpAgents.some((x) => x.id === draft.id);
                  save(exists ? settings.acpAgents.map((x) => (x.id === draft.id ? { ...x, ...draft } : x)) : [...settings.acpAgents, { ...draft, builtin: false }]);
                  setDraft(null);
                }}
              >
                Save
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setDraft(null)}>
                Cancel
              </Button>
            </div>
          </div>
        </div>
      ) : (
        <Button icon="plus" onClick={() => setDraft({ id: '', name: '', description: '', command: '', args: [] })}>
          Add ACP agent
        </Button>
      )}
    </div>
  );
}
