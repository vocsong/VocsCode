/** Making and changing a bot: who it is, what it runs on, where it works and how far it goes alone. */
import { useEffect, useState } from 'react';
import { BOT_COLORS, BOT_CONTEXT_LIMITS, BOT_HARNESSES, BOT_LIMITS, BOT_PROACTIVITY, DEFAULT_CONTEXT_LIMITS, PROACTIVITY_LABELS, WORKING_JOBS, type Bot, type BotContextLimit, type BotProfile } from '../../../../shared/bots';
import { autoCompactionThresholdLabel } from '../../../../shared/compaction';
import { closestPermissionMode, effortOptionsFor, HARNESS_BY_ID, permissionModeHint, PERMISSION_MODE_LABELS } from '../../../../shared/harness-meta';
import type { IpcResponse } from '../../../../shared/ipc';
import type { AppSettings, EffortLevel, PermissionMode } from '../../../../shared/types';
import { canInvoke, invoke, invokeErrorMessage } from '../../api';
import { basename } from '../../format';
import { addProjectFolder } from '../../sessionActions';
import { toastError, useStore } from '../../store';
import { openBot, useBots } from '../../store/bots';
import { modelCatalogKey } from '../../store/types';
import { ModelPicker } from '../ModelPicker';
import { askConfirm, Button, Field, Modal, Spinner } from '../ui';
import { AutoReviews } from './AutoReview';
import './bots.css';

const HOURS = Array.from({ length: 25 }, (_, hour) => hour);
const clock = (hour: number) => `${String(hour).padStart(2, '0')}:00`;

function fresh(settings: AppSettings, count: number): BotProfile {
  const harness = BOT_HARNESSES.find((id) => id === settings.defaultHarness) ?? 'claude';
  const model = settings.defaultModelByHarness[harness];
  return {
    // Its chat mostly passes work on, whatever effort sessions usually get.
    name: '', role: '', color: BOT_COLORS[count % BOT_COLORS.length] ?? 'blue', harness, ...(model ? { model } : {}), effort: 'medium', projects: 'all',
    permissionMode: closestPermissionMode(harness, settings.defaultPermissionMode), merge: 'ask', proactivity: 'suggest', hours: { from: 8, to: 20 }
  };
}

function profileOf(bot: Bot): BotProfile {
  const { name, role, color, harness, model, effort, contextLimit, jobContextLimit, projects, permissionMode, merge, afterMerge, proactivity, hours } = bot;
  return { name, role, color, harness, ...(bot.jobHarness ? { jobHarness: bot.jobHarness } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(contextLimit ? { contextLimit } : {}), ...(jobContextLimit ? { jobContextLimit } : {}), projects, permissionMode, merge, ...(afterMerge ? { afterMerge } : {}), proactivity, hours };
}

function ContextLimit({ label, hint, harness, value, standard, onChange }: { label: string; hint: string; harness: BotProfile['harness']; value: BotContextLimit | undefined; standard: BotContextLimit; onChange: (next: BotContextLimit) => void }) {
  return <Field label={label} hint={harness === 'antigravity' ? 'Antigravity decides this by itself.' : hint}>
    <select value={value ?? standard} disabled={harness === 'antigravity'} onChange={(e) => onChange(e.target.value as BotContextLimit)}>
      {BOT_CONTEXT_LIMITS.map((limit) => <option key={limit} value={limit}>{limit === 'app' ? 'Same as the app setting' : `${autoCompactionThresholdLabel(limit)}${limit === standard ? ' (default)' : ''}`}</option>)}
    </select>
  </Field>;
}

/** Per project, and saved at once: every bot goes by it. */
function PullRequests({ settings, roots }: { settings: AppSettings; roots: readonly string[] }) {
  const [rules, setRules] = useState<IpcResponse<'bots:draftRules'>>([]);
  useEffect(() => { void invoke('bots:draftRules', undefined).then(setRules, toastError); }, []);
  if (!roots.length) return null;
  const save = (root: string, value: string) => {
    const { pullRequests: _old, ...rest } = settings.folderSessionDefaults?.[root] ?? {};
    void invoke('settings:update', { folderSessionDefaults: { ...settings.folderSessionDefaults, [root]: { ...rest, ...(value === 'draft' || value === 'ready' ? { pullRequests: value } : {}) } } }).catch(toastError);
  };
  return (
    <div className="field wide" data-testid="bot-pull-requests">
      <span className="field-label">Pull requests</span>
      <div className="bot-pull-requests">{roots.map((root) => {
        const chosen = settings.folderSessionDefaults?.[root]?.pullRequests;
        const rule = rules.find((entry) => entry.root === root);
        return (
          <div key={root} className="bot-pull-request">
            <label title={root}><span>{basename(root)}</span>
              <select value={chosen ?? ''} onChange={(e) => save(root, e.target.value)}>
                <option value="">Ready for review (default)</option>
                <option value="ready">Always ready for review</option>
                <option value="draft">Draft until its proof is complete</option>
              </select>
            </label>
            {rule && !chosen && <div className="field-hint">{rule.file} says: “{rule.says}” <Button size="sm" variant="ghost" onClick={() => save(root, 'draft')}>Use drafts</Button></div>}
          </div>
        );
      })}</div>
      <span className="field-hint">For all bots, saved at once. What you ask for in one job wins.</span>
    </div>
  );
}

export function BotEditor({ bot, onClose }: { bot?: Bot; onClose: () => void }) {
  const settings = useStore((s) => s.settings);
  const count = useBots((s) => s.bots.length);
  if (!settings) return null;
  return <Form key={bot?.id ?? 'new'} bot={bot} settings={settings} initial={bot ? profileOf(bot) : fresh(settings, count)} onClose={onClose} />;
}

function Form({ bot, settings, initial, onClose }: { bot?: Bot; settings: AppSettings; initial: BotProfile; onClose: () => void }) {
  const [profile, setProfile] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const patch = (next: Partial<BotProfile>) => setProfile((current) => ({ ...current, ...next }));
  const { harness, model, projects, permissionMode } = profile;
  const catalog = useStore((s) => s.modelCatalog[modelCatalogKey(harness)]);
  const availability = useStore((s) => s.availability[harness]);
  const runtime = profile.jobHarness ?? harness;
  const jobAvailability = useStore((s) => s.availability[runtime]);
  useEffect(() => { void useStore.getState().ensureModelCatalog(harness).catch(toastError); }, [harness]);
  const models = catalog?.models ?? [];
  const info = models.find((entry) => entry.provider === model?.provider && entry.id === model.model);
  const efforts = effortOptionsFor(HARNESS_BY_ID[harness], info);
  const folders = [...new Set([...settings.folders, ...(projects === 'all' ? [] : projects)])];
  const [limit, setLimit] = useState(String(bot?.maxWorkingJobs ?? WORKING_JOBS.default));
  const maxWorkingJobs = Number(limit);
  const validLimit = Number.isInteger(maxWorkingJobs) && maxWorkingJobs >= WORKING_JOBS.min && maxWorkingJobs <= WORKING_JOBS.max;
  const ready = validLimit && profile.name.trim() && (projects === 'all' || projects.length > 0);

  const pickHarness = (next: BotProfile['harness']) => {
    if (next === harness) return;
    const { model: _model, ...rest } = profile;
    const remembered = settings.defaultModelByHarness[next];
    setProfile({ ...rest, harness: next, ...(remembered ? { model: remembered } : {}), permissionMode: closestPermissionMode(profile.jobHarness ?? next, permissionMode) });
  };
  const addProject = async () => {
    try {
      const root = await addProjectFolder();
      // On "All projects" the new one is covered already.
      if (root) setProfile((current) => current.projects === 'all' || current.projects.includes(root) ? current : { ...current, projects: [...current.projects, root] });
    } catch (cause) {
      setError(invokeErrorMessage(cause));
    }
  };
  const save = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    try {
      const { effort, ...rest } = profile;
      // Another model may not have the level that was chosen before.
      const value = { ...rest, maxWorkingJobs, ...(effort && efforts.includes(effort) ? { effort } : {}), name: profile.name.trim(), role: profile.role.trim() };
      const saved = bot ? await invoke('bots:update', { id: bot.id, profile: value }) : await invoke('bots:create', value);
      onClose();
      if (!bot) {
        if (useStore.getState().settings?.sidebarView !== 'bots') await invoke('settings:update', { sidebarView: 'bots' });
        await openBot(saved.id);
      }
    } catch (cause) {
      setError(invokeErrorMessage(cause));
      setBusy(false);
    }
  };
  const remove = async (anchor: HTMLElement) => {
    if (!bot || !await askConfirm({ title: `Delete ${bot.name}?`, body: 'Its memory and conversation are deleted for good. Sessions from its jobs stay in the archive.', confirmLabel: 'Delete bot', danger: true, anchor })) return;
    try { await invoke('bots:remove', { id: bot.id }); onClose(); } catch (cause) { setError(invokeErrorMessage(cause)); }
  };
  const archive = async () => {
    if (!bot) return;
    try { await invoke('bots:archive', { id: bot.id, archived: !bot.archived }); onClose(); } catch (cause) { setError(invokeErrorMessage(cause)); }
  };

  return (
    <Modal title={bot ? `${bot.name} settings` : 'New bot'} width={760} onClose={onClose} footer={<>
      {bot && <Button variant="ghost" icon="trash" onClick={(e) => void remove(e.currentTarget)}>Delete</Button>}
      {bot && <Button variant="ghost" icon={bot.archived ? 'restore' : 'archive'} onClick={() => void archive()}>{bot.archived ? 'Restore' : 'Archive'}</Button>}
      <span className="spacer" />
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={!ready || busy} onClick={() => void save()}>{busy && <Spinner size={12} />}{bot ? 'Save' : 'Create bot'}</Button>
    </>}>
      <form className="bot-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {error && <div className="callout warn wide" role="alert">{error}</div>}
        <Field label="Name"><input autoFocus maxLength={BOT_LIMITS.name} value={profile.name} placeholder="Desktop Dev" onChange={(e) => patch({ name: e.target.value })} /></Field>
        <div className="field"><span className="field-label">Colour</span><div className="bot-swatches" role="group" aria-label="Colour">
          {BOT_COLORS.map((color) => <button key={color} type="button" className="bot-swatch" data-bot-color={color} aria-label={color} aria-pressed={profile.color === color} onClick={() => patch({ color })} />)}
        </div></div>
        <div className="wide"><Field label="What is it for?" hint="Its area of work and how you like it done. You can also just tell it things in chat."><textarea rows={3} maxLength={BOT_LIMITS.role} value={profile.role} placeholder="Looks after the desktop app. Prefers small pull requests with tests." onChange={(e) => patch({ role: e.target.value })} /></Field></div>
        <div className="field wide">
          <span className="field-label">Projects</span>
          <div className="segmented" role="group" aria-label="Projects" style={{ alignSelf: 'flex-start' }}>
            <button type="button" className={`segment${projects === 'all' ? ' active' : ''}`} aria-pressed={projects === 'all'} onClick={() => patch({ projects: 'all' })}>All projects</button>
            <button type="button" className={`segment${projects === 'all' ? '' : ' active'}`} aria-pressed={projects !== 'all'} onClick={() => { if (projects === 'all') patch({ projects: settings.folders.slice(0, 1) }); }}>Only these</button>
          </div>
          {projects !== 'all' && <div className="bot-projects">
            {folders.map((root) => <label key={root} className="bot-check" title={root}>
              <input type="checkbox" checked={projects.includes(root)} onChange={(e) => patch({ projects: e.target.checked ? [...projects, root] : projects.filter((entry) => entry !== root) })} /><span>{basename(root)}</span>
            </label>)}
            {!folders.length && <span className="muted small">No projects yet.</span>}
          </div>}
          {canInvoke('app:pickFolder') && <Button variant="ghost" size="sm" icon="plus" style={{ alignSelf: 'flex-start' }} onClick={() => void addProject()}>Add project</Button>}
        </div>
        <PullRequests settings={settings} roots={projects === 'all' ? settings.folders : projects} />
        <AutoReviews roots={projects === 'all' ? settings.folders : projects} {...(bot ? { bot } : {})} />
        <div className="field">
          <span className="field-label">Harness</span>
          <div className="segmented" role="group" aria-label="Harness" style={{ alignSelf: 'flex-start' }}>
            {BOT_HARNESSES.map((id) => <button key={id} type="button" className={`segment${harness === id ? ' active' : ''}`} aria-pressed={harness === id} onClick={() => pickHarness(id)}>{HARNESS_BY_ID[id].name}</button>)}
          </div>
          <span className="field-hint">{availability && !availability.available ? availability.detail ?? 'Not set up on this computer yet.' : harness === 'antigravity' ? 'Sign in with agy login. Vocs Code only sends direct user messages to this conversation.' : 'Used for the bot’s conversation.'}</span>
        </div>
        <Field label="Effort" hint="For its chat and its jobs. A job gets another level only if you ask for it.">
          <select value={profile.effort ?? ''} onChange={(e) => { const { effort: _old, ...rest } = profile; setProfile(e.target.value ? { ...rest, effort: e.target.value as EffortLevel } : rest); }}>
            <option value="">App default</option>
            {efforts.map((level) => <option key={level} value={level}>{level}</option>)}
          </select>
        </Field>
        <div className="wide"><Field label="Job runtime" hint={!profile.jobHarness ? 'New job sessions use the conversation’s harness and model.' : jobAvailability && !jobAvailability.available ? `Check ${HARNESS_BY_ID[runtime].name} in Settings → Harnesses.` : `New jobs use the default model for ${HARNESS_BY_ID[runtime].name}.${runtime === 'antigravity' ? ' Sign in with agy login.' : ''}`}>
          <select value={profile.jobHarness ?? ''} onChange={(event) => {
            const { jobHarness: _old, ...rest } = profile;
            const jobHarness = BOT_HARNESSES.find((id) => id === event.target.value);
            setProfile({ ...rest, ...(jobHarness ? { jobHarness } : {}), permissionMode: closestPermissionMode(jobHarness ?? harness, permissionMode) });
          }}>
            <option value="">Same as conversation</option>
            {BOT_HARNESSES.map((id) => <option key={id} value={id}>{HARNESS_BY_ID[id].name}</option>)}
          </select>
        </Field></div>
        <div className="field wide"><span className="field-label">{profile.jobHarness ? 'Conversation model' : 'Model'}</span>
          <ModelPicker models={models} loading={catalog?.loading} error={catalog?.error} selected={model} autoFocus={false} clearOption={{ label: 'Harness default' }}
            onSelect={(next) => { const { model: _old, ...rest } = profile; setProfile(next ? { ...rest, model: { provider: next.provider, model: next.id } } : rest); }} />
        </div>
        <div className="wide"><Field label="Maximum concurrent jobs" hint={validLimit ? 'Extra jobs wait for a free slot. Lowering this limit won’t stop running jobs.' : `Enter a whole number from ${WORKING_JOBS.min} to ${WORKING_JOBS.max}.`}>
          <input type="number" min={WORKING_JOBS.min} max={WORKING_JOBS.max} step={1} required aria-invalid={!validLimit} value={limit} onChange={(e) => setLimit(e.target.value)} />
        </Field></div>
        <ContextLimit label="Context limit, chat" hint="At this size, older messages are summarised: details can get lost, and each turn uses less." harness={harness} value={profile.contextLimit} standard={DEFAULT_CONTEXT_LIMITS.chat} onChange={(contextLimit) => patch({ contextLimit })} />
        <ContextLimit label="Context limit, jobs" hint="The same for each of its jobs. Running ones follow a change from their next turn." harness={runtime} value={profile.jobContextLimit} standard={DEFAULT_CONTEXT_LIMITS.job} onChange={(jobContextLimit) => patch({ jobContextLimit })} />
        <Field label="On its own" hint={PROACTIVITY_LABELS[profile.proactivity].description}>
          <select value={profile.proactivity} onChange={(e) => patch({ proactivity: e.target.value as BotProfile['proactivity'] })}>
            {BOT_PROACTIVITY.map((level) => <option key={level} value={level}>{PROACTIVITY_LABELS[level].label}</option>)}
          </select>
        </Field>
        <Field label="Merging" hint={profile.merge === 'ask' ? 'Every merge waits for your click. “Merge when ready” on a job’s card lets that one through.' : 'Merges a pull request it judged ready once checks pass. Anything GitHub blocks still comes to you.'}>
          <select value={profile.merge} onChange={(e) => patch({ merge: e.target.value as BotProfile['merge'] })}>
            <option value="ask">Always ask me</option>
            <option value="auto">Merge when checks pass</option>
          </select>
        </Field>
        <Field label="After a merge" hint={profile.afterMerge ? 'Each job works in its own copy. Your folder stays as it is until you pull.' : 'Each job works in its own copy, and your folder stays on its branch. After a merge, that branch is brought up to date, never over your own changes.'}>
          <select value={profile.afterMerge ?? ''} onChange={(e) => { const { afterMerge: _old, ...rest } = profile; setProfile(e.target.value ? { ...rest, afterMerge: 'leave' } : rest); }}>
            <option value="">Update my local branch (default)</option>
            <option value="leave">Leave my folder alone</option>
          </select>
        </Field>
        <Field label="What its jobs may do" hint={permissionModeHint(runtime, permissionMode)}>
          <select value={permissionMode} onChange={(e) => patch({ permissionMode: e.target.value as PermissionMode })}>
            {HARNESS_BY_ID[runtime].capabilities.permissionModes.filter((mode) => mode !== 'plan').map((mode) => <option key={mode} value={mode}>{PERMISSION_MODE_LABELS[mode].label}</option>)}
          </select>
        </Field>
        {profile.proactivity === 'suggest' && <div className="field"><span className="field-label">May check in between</span><div className="row gap8">
          <select aria-label="From" value={profile.hours.from} onChange={(e) => { const from = Number(e.target.value); patch({ hours: { from, to: Math.max(from + 1, profile.hours.to) } }); }}>{HOURS.slice(0, 24).map((hour) => <option key={hour} value={hour}>{clock(hour)}</option>)}</select>
          <select aria-label="Until" value={profile.hours.to} onChange={(e) => { const to = Number(e.target.value); patch({ hours: { from: Math.min(to - 1, profile.hours.from), to } }); }}>{HOURS.slice(1).map((hour) => <option key={hour} value={hour}>{clock(hour)}</option>)}</select>
        </div></div>}
      </form>
    </Modal>
  );
}
