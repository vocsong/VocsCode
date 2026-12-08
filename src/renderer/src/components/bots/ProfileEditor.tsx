import { useState } from 'react';
import type { BotCatalog, BotProfileInput, BotProfileRevision } from '../../../../shared/bots';
import { Button, Field } from '../ui';
import { HostField, hostLabel } from './bot-ui';

function inputOf(value: BotProfileInput): BotProfileInput {
  const { name, instructions, skills, harness, model, hostOverrideId } = value;
  return { name, instructions, skills, harness, model, hostOverrideId };
}

export function ProfileEditor({ initial, catalog, ownerHost, saved, busy, onSave }: {
  initial: BotProfileInput; catalog: BotCatalog; ownerHost: string; saved?: BotProfileRevision; busy: boolean;
  onSave: (profile: BotProfileInput, version: number) => Promise<unknown>;
}) {
  const [draft, setDraft] = useState<BotProfileInput>();
  const [base, setBase] = useState<number>();
  const profile = draft ?? inputOf(saved ?? initial);
  const version = base ?? saved?.version ?? 0;
  const stale = !!saved && saved.version !== version;
  const patch = (fields: Partial<BotProfileInput>) => {
    setDraft({ ...profile, ...fields });
    setBase(version);
  };
  const runners = catalog.capabilities.runners.filter((r) => r.hostId === (profile.hostOverrideId ?? ownerHost));
  const harnesses = [...new Set(runners.map((r) => r.harness))];
  const models = [...new Set(runners.filter((r) => r.harness === profile.harness).map((r) => r.model))];
  return <form className="bots-form" onSubmit={(e) => e.preventDefault()}>
    {saved && <p className="muted">Saved profile revision {saved.version}{saved.archived ? ' · Archived' : ''}</p>}
    {stale && <div className="bots-card">
      <p role="status">The saved profile changed. Compare it with your draft before retrying.</p>
      <details><summary>Latest saved profile</summary>
        <p>{saved.name}</p><pre>{saved.instructions}</pre>
        <p>Host: {hostLabel(catalog.hosts, saved.hostOverrideId ?? ownerHost, saved.hostOverrideId ? 'bot' : 'owner')} · Harness: {saved.harness ?? 'Not set'} · Model: {saved.model ?? 'Not set'}</p>
        <ul>{saved.skills.map(({ name, revision }) => <li key={name}>{name} · {revision}</li>)}</ul>
      </details>
      <div className="bots-actions">
        <Button disabled={busy || saved.archived} onClick={() => setBase(saved.version)}>Keep draft on latest revision</Button>
        <Button disabled={busy} onClick={() => { setDraft(undefined); setBase(undefined); }}>Use latest saved profile</Button>
      </div>
    </div>}
    <fieldset disabled={busy || saved?.archived} className="bots-fields">
      <Field label="Bot name"><input required maxLength={100} value={profile.name} onChange={(e) => patch({ name: e.target.value })} /></Field>
      <Field label="Role and instructions"><textarea required maxLength={16000} rows={4} value={profile.instructions} onChange={(e) => patch({ instructions: e.target.value })} /></Field>
      <HostField label="Default host" value={profile.hostOverrideId} hosts={catalog.hosts} inheritedId={ownerHost} inheritedSource="owner" overrideSource="bot" onChange={(hostOverrideId) => patch({ hostOverrideId })} />
      <Selection label="Default harness" value={profile.harness} choices={harnesses} onChange={(harness) => patch({ harness })} />
      <Selection label="Default model" value={profile.model} choices={models} onChange={(model) => patch({ model })} />
      <fieldset className="bots-fields">
        <legend>Reviewed skill pins</legend>
        {!catalog.skills.length && <p className="muted">No reviewed skills are available.</p>}
        {profile.skills.filter((pin) => !catalog.skills.some((skill) => skill.name === pin.name && skill.revision === pin.revision)).map((pin) => <label key={pin.name}>
          <input type="checkbox" checked onChange={() => patch({ skills: profile.skills.filter(({ name }) => name !== pin.name) })} /> {pin.name} · saved revision {pin.revision} (unavailable)
        </label>)}
        {catalog.skills.map(({ name, revision, description }) => {
          const selected = profile.skills.some((pin) => pin.name === name && pin.revision === revision);
          return <label key={name} title={description}><input type="checkbox" checked={selected} disabled={!selected && profile.skills.length >= 32 && !profile.skills.some((pin) => pin.name === name)} onChange={() => {
            const skills = profile.skills.filter((pin) => pin.name !== name);
            patch({ skills: selected ? skills : [...skills, { name, revision }] });
          }} /> {name} · {revision}</label>;
        })}
      </fieldset>
      <div className="bots-actions"><Button variant="primary" disabled={stale || !profile.name.trim() || !profile.instructions.trim()} onClick={() => {
        if (!busy && !saved?.archived) void onSave(profile, version).then((ok) => { if (ok) { setDraft(undefined); setBase(undefined); } });
      }}>Save bot</Button></div>
    </fieldset>
  </form>;
}

function Selection({ label, value, choices, onChange }: { label: string; value: string | null; choices: string[]; onChange: (value: string | null) => void }) {
  return <Field label={label}><select value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
    <option value="">Not set</option>
    {value && !choices.includes(value) && <option value={value}>{value} (unavailable)</option>}
    {choices.map((choice) => <option key={choice}>{choice}</option>)}
  </select></Field>;
}
