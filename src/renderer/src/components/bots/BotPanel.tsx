/** A bot's side panel: its jobs, and what it remembers. */
import { useMemo, useState } from 'react';
import { BotCompute } from './BotCompute';
import { computePort } from './compute-port';
import { BOT_LIMITS, isOverJob, jobStatus, type Bot, type BotMemory } from '@shared/bots';
import { invoke } from '../../api';
import { basename } from '../../format';
import { toastError, useStore } from '../../store';
import { endedJobs, reviewLeftovers, sessionsOf, startFresh, useBots } from '../../store/bots';
import { askConfirm, Button } from '../ui';
import { JobCard } from './BotCards';
import './bots.css';

export function BotJobsTab({ bot }: { bot: Bot }) {
  const port = useMemo(() => computePort(bot.id), [bot.id]);
  const all = useBots((s) => s.jobs);
  const sessions = useStore((s) => s.sessions);
  const folders = useStore((s) => s.settings?.folders);
  const jobs = all.filter((job) => job.botId === bot.id).sort((a, b) => b.createdAt - a.createdAt);
  const open = jobs.filter((job) => !isOverJob(job));
  const waiting = open.filter((job) => jobStatus(job, sessionsOf(job, sessions)) === 'needs-you');
  const projects = bot.projects === 'all' ? folders ?? [] : bot.projects;
  const merged = jobs.filter((job) => job.mergedBy);
  const sentBack = jobs.reduce((sum, job) => sum + job.sentBack, 0);
  const group = (title: string, list: typeof jobs) => list.length > 0 && <section aria-label={title}><h3>{title}</h3>{list.map((job) => <JobCard key={job.id} job={job} />)}</section>;
  return (
    <div className="bot-panel" data-testid="bot-jobs">
      <BotCompute botId={bot.id} port={port} />
      {!jobs.length && <p className="muted small">No jobs yet. Ask {bot.name} for something in the chat.</p>}
      {group('Needs you', waiting)}
      {group('Open', open.filter((job) => !waiting.includes(job)))}
      {group('Ended', endedJobs(jobs))}
      {(merged.length > 0 || sentBack > 0) && <p className="muted small">Merged {merged.length} · by itself {merged.filter((job) => job.mergedBy === 'bot').length} · sent back {sentBack}</p>}
      {projects.length > 0 && <section aria-label="Leftovers">
        <h3>Leftovers</h3>
        <p className="muted small">Worktrees and branches that no session or job uses any more.</p>
        <div className="bot-card-actions">{projects.slice(0, 8).map((root) => <Button key={root} size="sm" title={root} onClick={() => reviewLeftovers(root)}>Review {basename(root)}</Button>)}</div>
      </section>}
    </div>
  );
}

export function BotMemoryTab({ bot }: { bot: Bot }) {
  const [draft, setDraft] = useState('');
  const save = (text: string, memoryId?: string) => invoke('bots:memory', { id: bot.id, text, ...(memoryId ? { memoryId } : {}) });
  const add = async () => {
    if (!draft.trim()) return;
    try { await save(draft); setDraft(''); } catch (error) { toastError(error); }
  };
  const askFresh = async (anchor: HTMLElement) => {
    if (!await askConfirm({ title: 'Start a fresh conversation?', body: `${bot.name} keeps its memory and its jobs. The current conversation moves to the archive.`, confirmLabel: 'Start fresh', anchor })) return;
    try { await startFresh(bot); } catch (error) { toastError(error); }
  };
  return (
    <div className="bot-panel" data-testid="bot-memory">
      <section aria-label="Memory">
        <h3>What {bot.name} remembers</h3>
        {!bot.memory.length && <p className="muted small">Nothing yet. It saves lasting preferences you mention, and you can add your own.</p>}
        {bot.memory.map((memory) => <MemoryRow key={`${memory.id}:${memory.at}`} memory={memory} onSave={(text) => save(text, memory.id)} />)}
        <div className="bot-memory">
          <textarea rows={2} aria-label="Add a memory" placeholder="Add something it should always know" maxLength={BOT_LIMITS.memory} value={draft} onChange={(e) => setDraft(e.target.value)} />
          <Button size="sm" disabled={!draft.trim()} onClick={() => void add()}>Add</Button>
        </div>
      </section>
      <section aria-label="Conversation">
        <h3>Conversation</h3>
        <p className="muted small">A long conversation costs more and gets less precise. Starting fresh keeps the memory.</p>
        <div><Button size="sm" onClick={(e) => void askFresh(e.currentTarget)}>Start fresh</Button></div>
      </section>
    </div>
  );
}

function MemoryRow({ memory, onSave }: { memory: BotMemory; onSave: (text: string) => Promise<unknown> }) {
  const [text, setText] = useState(memory.text);
  const changed = text.trim() !== memory.text;
  return (
    <div className="bot-memory" data-testid="bot-memory-row">
      <textarea rows={2} aria-label={`Memory from ${memory.by === 'bot' ? 'the bot' : 'you'}`} title={`${memory.by === 'bot' ? 'Saved by the bot' : 'Written by you'} on ${new Date(memory.at).toLocaleDateString()}`} maxLength={BOT_LIMITS.memory} value={text} onChange={(e) => setText(e.target.value)} />
      {changed ? <Button size="sm" onClick={() => void onSave(text).catch(toastError)}>{text.trim() ? 'Save' : 'Remove'}</Button>
        : <Button size="sm" variant="ghost" icon="x" aria-label="Forget this" title="Forget this" onClick={() => void onSave('').catch(toastError)} />}
    </div>
  );
}
