import { useState } from 'react';
import type { BotProfile } from '../../../../shared/bots';
import { invokeBot, unwrapBot } from '../../bots-preview';
import { askConfirm, Button, Field } from '../ui';
import type { BotTask } from './bot-ui';

export function BotMemory({ bot, busy, run }: { bot: BotProfile; busy: boolean; run: BotTask }) {
  const { preferences: saved } = bot;
  const [draft, setDraft] = useState<{ text: string; version: number }>();
  const text = draft?.text ?? saved.text ?? '';
  const stale = !!draft && draft.version !== saved.version;
  return <form className="bots-form" onSubmit={(e) => {
    e.preventDefault();
    if (!draft || busy || stale || !text.trim()) return;
    void run(async () => unwrapBot(await invokeBot('bots:memoryEdit', { botId: bot.id, expectedVersion: draft.version, text }))).then((reply) => {
      if (reply) setDraft(undefined);
    });
  }}>
    <h2>Bot preferences</h2>
    <p className="muted">Only preferences you save here are stored for this bot. Conversation text is never saved as a preference. Project, personal and collection memory are separate.</p>
    <div className="bots-card"><strong>Stored preferences · Version {saved.version}</strong>
      {saved.text === null ? <p>Nothing stored.</p> : <pre aria-label="Stored preference text">{saved.text}</pre>}
    </div>
    {stale && <div role="status" className="bots-card">
      <p>The saved preferences changed. Your draft is unchanged.</p>
      <div className="bots-actions">
        <Button disabled={busy} onClick={() => setDraft({ text, version: saved.version })}>Keep preference draft on latest version</Button>
        <Button disabled={busy} onClick={() => setDraft(undefined)}>Use saved preferences</Button>
      </div>
    </div>}
    <Field label="Preference text"><textarea rows={5} maxLength={8000} value={text} readOnly={busy} onChange={(e) => setDraft({ text: e.target.value, version: draft?.version ?? saved.version })} /></Field>
    <div className="bots-actions">
      <Button type="submit" variant="primary" disabled={busy || stale || !draft || !text.trim()}>Save preferences</Button>
      <Button disabled={busy || saved.text === null} onClick={async () => {
        if (!await askConfirm({ title: 'Forget stored preferences?', body: 'Only this bot’s saved preferences will be cleared. Conversation and job history will stay.', confirmLabel: 'Forget preferences', danger: true })) return;
        const reply = await run(async () => unwrapBot(await invokeBot('bots:forget', { botId: bot.id, expectedVersion: saved.version })));
        if (reply) setDraft((current) => current && { ...current, version: reply.version });
      }}>Forget preferences</Button>
    </div>
  </form>;
}
