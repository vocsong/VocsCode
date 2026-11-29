/**
 * Mission Control (docs/ASSIGNMENTS.md): every Assignment in one place, grouped by who has to act,
 * with an inspector for the selected one and the New assignment form. It reads host facts only
 * (`assignments:list`, `assignments:get`) and acts through the same typed channels as the rest of the
 * app (`mission:stop` / `mission:resume`, `assignments:create`); nothing here decides an outcome.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AssignmentDetail, AssignmentEvent, AssignmentQueue, AssignmentStatus, AssignmentView } from '../../../shared/assignments';
import { HARNESS_BY_ID } from '../../../shared/harness-meta';
import type { GitIssue } from '../../../shared/git-types';
import type { HarnessId } from '../../../shared/harness-types';
import { missionSupport, type IssuePrVariant, type MissionStage } from '../../../shared/mission-mode';
import { invoke, invokeErrorMessage } from '../api';
import { relTime } from '../format';
import { toastError, useStore } from '../store';
import { askConfirm, Badge, Button, EmptyState, Field, Icon, Modal } from './ui';
import './mission-control.css';

const QUEUES: { id: AssignmentQueue; label: string; empty: string }[] = [
  { id: 'needs_you', label: 'Needs you', empty: 'Nothing is waiting on you.' },
  { id: 'running', label: 'Running', empty: 'Nothing is running.' },
  { id: 'done', label: 'Done', empty: 'Nothing has finished yet.' }
];
const DONE_SHOWN = 12;

const STATUS_LABEL: Record<AssignmentStatus, string> = {
  running: 'Running',
  needs_you: 'Needs you',
  interrupted: 'Interrupted',
  pr_open: 'PR open',
  done_local: 'Done (local branch)',
  merged: 'Merged',
  closed: 'PR closed',
  stopped: 'Stopped'
};

const STATUS_TONE: Record<AssignmentStatus, 'neutral' | 'green' | 'amber' | 'red' | 'blue' | 'purple'> = {
  running: 'blue',
  needs_you: 'amber',
  interrupted: 'amber',
  pr_open: 'purple',
  done_local: 'green',
  merged: 'green',
  closed: 'neutral',
  stopped: 'neutral'
};

const STAGE_LABEL: Record<MissionStage, string> = {
  working: 'Building',
  reviewing: 'In review',
  verifying: 'Running checks',
  publishing: 'Opening the PR',
  ci: 'Waiting on CI',
  ready: 'Ready to merge',
  published: 'Finished'
};

const VARIANT_LABEL: Record<IssuePrVariant, string> = { feature: 'Feature', bug: 'Bug fix', ui: 'UI change', investigate: 'Investigation' };

function presetLabel(a: AssignmentView): string {
  if (a.preset.id === 'classic') return 'Classic';
  return `Issue→PR · ${VARIANT_LABEL[a.preset.variant ?? 'feature']}`;
}

const folderName = (root: string) => root.split(/[\\/]/).filter(Boolean).pop() ?? root;

/** One line on what happens next and who does it, as the queue row and the decision panel say it. */
function nextStep(a: AssignmentView): { who: 'you' | 'agents' | 'github' | 'nobody'; text: string } {
  switch (a.status) {
    case 'needs_you':
      return { who: 'you', text: a.review?.status === 'changes' && a.review.changesRounds >= 3 ? 'The Reviewer asked for changes three times: answer the Lead.' : 'The Lead is waiting on you: open it and answer.' };
    case 'interrupted':
      return { who: 'you', text: 'The app closed mid-run. Resume it when you are ready.' };
    case 'pr_open':
      return a.stage === 'ci' ? { who: 'github', text: 'The draft PR is waiting on CI; the app marks it ready when the required checks pass.' } : { who: 'you', text: 'Review the PR and merge it on GitHub.' };
    case 'running':
      return { who: 'agents', text: a.stage ? `${STAGE_LABEL[a.stage]}.` : 'The Lead and Builders are working.' };
    case 'done_local':
      return { who: 'nobody', text: 'Finished on a local branch; there is no PR.' };
    case 'merged':
      return { who: 'nobody', text: a.pr?.mergeSha ? `Merged as ${a.pr.mergeSha.slice(0, 12)}.` : 'Merged.' };
    case 'closed':
      return { who: 'nobody', text: 'The PR was closed without merging.' };
    case 'stopped':
      return { who: 'nobody', text: 'Stopped. Work that never reached the PR stays on its branch.' };
  }
}

const WHO_LABEL = { you: 'You', agents: 'Agents', github: 'GitHub CI', nobody: '—' } as const;

/** The pipeline as a row of steps; Classic has no review or CI. */
function steps(a: AssignmentView): { label: string; state: 'done' | 'current' | 'todo' | 'failed' }[] {
  const issuePr = a.preset.id === 'issue_pr';
  const order = issuePr ? ['Plan & build', 'Review', 'Checks', 'Draft PR', 'CI', 'Ready', 'Merged'] : ['Plan & build', 'PR', 'Merged'];
  const at = (() => {
    if (a.status === 'merged') return order.length;
    if (!issuePr) return a.status === 'pr_open' ? 1 : a.status === 'done_local' ? 1 : 0;
    switch (a.stage) {
      case 'reviewing': return 1;
      case 'verifying': return 2;
      case 'publishing': return 3;
      case 'ci': return 4;
      case 'ready': return 5;
      case 'published': return a.preset.variant === 'investigate' ? 1 : 3;
      default: return 0;
    }
  })();
  const stopped = a.status === 'stopped' || a.status === 'closed';
  return order.map((label, i) => ({ label, state: i < at ? 'done' : i === at ? (stopped ? 'failed' : a.status === 'done_local' && i === at ? 'done' : 'current') : 'todo' }));
}

function eventText(e: AssignmentEvent): string {
  const sha = e.sha ? ` on ${e.sha.slice(0, 9)}` : '';
  switch (e.type) {
    case 'assignment.created': return e.reason === 'backfill' ? 'Recorded an earlier mission' : 'Created';
    case 'assignment.status': return `${e.from ? STATUS_LABEL[e.from] : '?'} → ${e.to ? STATUS_LABEL[e.to] : '?'}`;
    case 'run.started': return 'Mission started';
    case 'run.removed': return 'Lead session deleted';
    case 'pr.linked': return 'PR opened';
    case 'checks.recorded': return `Repository checks ${e.outcome === 'pass' ? 'passed' : e.outcome === 'fail' ? 'failed' : 'could not run'}${sha}`;
    case 'review.requested': return `Review requested${sha}`;
    case 'review.returned': return e.verdict === 'approve' ? `Reviewer approved${sha}` : `Reviewer asked for changes${sha}`;
  }
}

const ACTOR_LABEL = { owner: 'You', app: 'App', github: 'GitHub' } as const;

function duration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

export function MissionControlView() {
  const setView = useStore((s) => s.setView);
  const assignments = useStore((s) => s.assignments);
  const loadAssignments = useStore((s) => s.loadAssignments);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [showAllDone, setShowAllDone] = useState(false);
  /** A created Assignment reaches the queue by push a moment after `assignments:create` answers. */
  const pendingMission = useRef<string | null>(null);

  useEffect(() => {
    void loadAssignments();
  }, [loadAssignments]);

  const groups = useMemo(() => {
    const by: Record<AssignmentQueue, AssignmentView[]> = { needs_you: [], running: [], done: [] };
    for (const a of assignments ?? []) by[a.queue].push(a);
    return by;
  }, [assignments]);

  // Keep a selection: the first one that needs you, else the newest.
  useEffect(() => {
    if (!assignments?.length) return;
    if (selected && assignments.some((a) => a.id === selected)) return;
    setSelected((groups.needs_you[0] ?? groups.running[0] ?? assignments[0]).id);
  }, [assignments, groups, selected]);

  useEffect(() => {
    const missionId = pendingMission.current;
    const found = missionId ? assignments?.find((a) => a.runs.some((r) => r.missionId === missionId)) : undefined;
    if (found) {
      pendingMission.current = null;
      setSelected(found.id);
    }
  }, [assignments]);

  const current = assignments?.find((a) => a.id === selected) ?? null;

  return (
    <div className="skills mc" data-testid="mission-control">
      <div className="skills-top">
        <div className="skills-title">
          <Button variant="ghost" size="sm" icon="chevronRight" className="rot180" onClick={() => setView('chat')} title="Back" />
          <Icon name="flag" size={16} /> Mission Control
          {assignments && (
            <span className="muted small">
              {groups.needs_you.length} need you · {groups.running.length} running
            </span>
          )}
        </div>
        <div className="skills-actions">
          <Button variant="primary" size="sm" icon="plus" onClick={() => setCreating(true)} data-testid="mc-new">
            New assignment
          </Button>
        </div>
      </div>

      {assignments === null ? (
        <div className="skills-loading">Loading…</div>
      ) : !assignments.length ? (
        <div className="mc-empty">
          <EmptyState icon="flag" title="No assignments yet">
            Every mission is recorded here. Start one with the Mission switch, or use New assignment for an Issue→PR one that is reviewed and checked before its PR opens.
          </EmptyState>
        </div>
      ) : (
        <div className="mc-body">
          <nav className="mc-queue" aria-label="Assignments">
            {QUEUES.map((q) => {
              const all = groups[q.id];
              const rows = q.id === 'done' && !showAllDone ? all.slice(0, DONE_SHOWN) : all;
              return (
                <section key={q.id} className={`mc-group mc-group-${q.id}`} data-testid={`mc-group-${q.id}`}>
                  <h3 className="mc-group-head">
                    {q.label}
                    <span className="mc-count">{all.length}</span>
                  </h3>
                  {!all.length && <p className="mc-group-empty">{q.empty}</p>}
                  {rows.map((a) => (
                    <QueueRow key={a.id} a={a} active={a.id === selected} onSelect={() => setSelected(a.id)} />
                  ))}
                  {q.id === 'done' && all.length > DONE_SHOWN && (
                    <button type="button" className="mc-more" onClick={() => setShowAllDone((v) => !v)}>
                      {showAllDone ? 'Show fewer' : `Show all ${all.length}`}
                    </button>
                  )}
                </section>
              );
            })}
          </nav>
          <div className="mc-inspector">{current ? <Inspector key={current.id} a={current} /> : null}</div>
        </div>
      )}
      {creating && <NewAssignmentDialog onClose={() => setCreating(false)} onCreated={(missionId) => {
        setCreating(false);
        // The queue updates by push; select the new one once it is there.
        const found = useStore.getState().assignments?.find((x) => x.runs.some((r) => r.missionId === missionId));
        if (found) setSelected(found.id);
        else pendingMission.current = missionId;
      }} />}
    </div>
  );
}

function QueueRow({ a, active, onSelect }: { a: AssignmentView; active: boolean; onSelect: () => void }) {
  const next = nextStep(a);
  return (
    <button type="button" className={`mc-row ${active ? 'active' : ''}`} onClick={onSelect} data-testid="mc-row" data-assignment-id={a.id} aria-current={active ? 'true' : undefined}>
      <span className={`mc-dot mc-dot-${a.queue}`} aria-hidden="true" />
      <span className="mc-row-main">
        <span className="mc-row-title" title={a.title}>{a.title}</span>
        <span className="mc-row-meta">
          {folderName(a.projectRoot)} · {presetLabel(a)} · {a.stage && a.status !== 'merged' && a.status !== 'stopped' ? STAGE_LABEL[a.stage] : STATUS_LABEL[a.status]}
        </span>
      </span>
      <span className="mc-row-side">
        <span className={`mc-owner mc-owner-${next.who}`}>{WHO_LABEL[next.who]}</span>
        <span className="mc-row-time">{relTime(a.updatedAt)}</span>
      </span>
    </button>
  );
}

function Inspector({ a }: { a: AssignmentView }) {
  const [detail, setDetail] = useState<AssignmentDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const sessions = useStore((s) => s.sessions);

  const load = useCallback(async () => {
    try {
      setDetail(await invoke('assignments:get', { id: a.id }));
    } catch (e) {
      toastError(e);
    }
  }, [a.id]);
  // Re-read whenever the queue says this Assignment changed.
  useEffect(() => {
    void load();
  }, [load, a.rev]);

  const run = a.runs.at(-1);
  const lead = run && !run.leadDeleted ? sessions.find((s) => s.id === run.leadId) : undefined;
  const next = nextStep(a);
  const live = a.status === 'running' || a.status === 'needs_you' || a.status === 'pr_open';

  const act = async (what: 'resume' | 'stop') => {
    if (!lead) return;
    if (what === 'stop' && !(await askConfirm({ title: 'Stop this assignment?', body: 'Every Builder stops. Work that never reached the PR stays on its branch.', confirmLabel: 'Stop', danger: true }))) return;
    setBusy(true);
    try {
      await invoke(what === 'resume' ? 'mission:resume' : 'mission:stop', { leadId: lead.id });
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };

  const brief = detail?.assignment.brief;
  const events = detail ? [...detail.events].reverse() : [];

  return (
    <article className="mc-detail" data-testid="mc-inspector">
      <header className="mc-detail-head">
        <h2 className="mc-detail-title">{a.title}</h2>
        <div className="mc-detail-badges">
          <Badge tone={STATUS_TONE[a.status]}>{STATUS_LABEL[a.status]}</Badge>
          <Badge tone="neutral">{presetLabel(a)}</Badge>
          <span className="muted small">{folderName(a.projectRoot)}{a.branch ? ` · ${a.branch}` : ''}</span>
        </div>
      </header>

      <ol className="mc-steps" aria-label="Progress">
        {steps(a).map((s) => (
          <li key={s.label} className={`mc-step mc-step-${s.state}`}>
            <span className="mc-step-mark" aria-hidden="true">{s.state === 'done' ? <Icon name="check" size={11} /> : s.state === 'failed' ? <Icon name="x" size={11} /> : null}</span>
            <span className="mc-step-label">{s.label}</span>
          </li>
        ))}
      </ol>

      <section className={`mc-decision mc-decision-${next.who}`} data-testid="mc-decision">
        <div className="mc-decision-text">
          <span className="mc-decision-who">{next.who === 'nobody' ? 'Finished' : `Next: ${WHO_LABEL[next.who]}`}</span>
          <span>{next.text}</span>
        </div>
        <div className="mc-decision-actions">
          {lead && (
            <Button size="sm" icon="arrowRight" onClick={() => void useStore.getState().setActive(lead.id).catch(toastError)} data-testid="mc-open-lead">
              Open the Lead
            </Button>
          )}
          {a.pr?.url && (
            <Button size="sm" icon="external" onClick={() => void invoke('app:openExternal', { url: a.pr!.url }).catch(toastError)}>
              Open the PR
            </Button>
          )}
          {lead && a.status === 'interrupted' && (
            <Button size="sm" variant="primary" icon="play" disabled={busy} onClick={() => void act('resume')}>
              Resume
            </Button>
          )}
          {lead && live && (
            <Button size="sm" variant="danger" icon="stop" disabled={busy} onClick={() => void act('stop')}>
              Stop
            </Button>
          )}
        </div>
      </section>

      <section className="mc-section">
        <h3>Request</h3>
        {brief ? <p className="mc-brief">{brief}</p> : <p className="muted small">This mission started before Assignments were recorded, so its request is in the Lead session.</p>}
        {a.criteria?.length ? (
          <ul className="mc-criteria">
            {a.criteria.map((c) => <li key={c}>{c}</li>)}
          </ul>
        ) : null}
        {a.source.kind === 'request' && a.source.issueUrl && (
          <button type="button" className="mc-link" onClick={() => void invoke('app:openExternal', { url: a.source.kind === 'request' ? a.source.issueUrl! : '' }).catch(toastError)}>
            <Icon name="external" size={12} /> {a.source.issueUrl.replace('https://github.com/', '')}
          </button>
        )}
      </section>

      {a.review && (
        <section className="mc-section" data-testid="mc-review">
          <h3>Review</h3>
          <p>
            {a.review.status === 'approved' ? 'Approved' : a.review.status === 'changes' ? 'Changes asked for' : a.review.status === 'requested' ? 'In review' : 'No verdict (the request was dropped)'}
            {a.review.sha ? ` · ${a.review.sha.slice(0, 9)}` : ''}
            {a.review.changesRounds ? ` · ${a.review.changesRounds} round${a.review.changesRounds === 1 ? '' : 's'} of changes` : ''}
            {a.review.blocking || a.review.suggestions ? ` · ${a.review.blocking} blocking, ${a.review.suggestions} suggestion${a.review.suggestions === 1 ? '' : 's'}` : ''}
          </p>
          <p className="muted small">The findings themselves are in the Lead session.</p>
        </section>
      )}

      {a.checks && (
        <section className="mc-section" data-testid="mc-checks">
          <h3>
            Repository checks
            <Badge tone={a.checks.outcome === 'pass' ? 'green' : a.checks.outcome === 'fail' ? 'red' : 'amber'}>{a.checks.outcome === 'pass' ? 'Passed' : a.checks.outcome === 'fail' ? 'Failed' : 'Blocked'}</Badge>
          </h3>
          <p className="muted small">Run by the app on {a.checks.sha.slice(0, 12)}, {relTime(a.checks.finishedAt)}.</p>
          <table className="mc-checks">
            <tbody>
              {a.checks.results.map((r) => (
                <tr key={r.id}>
                  <td className="mc-check-id">{r.id}{r.required ? '' : <span className="muted"> (optional)</span>}</td>
                  <td className={`mc-check-status mc-check-${r.status.replace(' ', '-').toLowerCase()}`}>{r.status}</td>
                  <td className="muted small">{r.durationMs !== undefined ? duration(r.durationMs) : ''}{r.reason ? ` · ${r.reason}` : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {a.pr && (
        <section className="mc-section">
          <h3>Pull request</h3>
          <p>
            <button type="button" className="mc-link" onClick={() => void invoke('app:openExternal', { url: a.pr!.url }).catch(toastError)}>
              {a.pr.url.replace('https://github.com/', '')}
            </button>
            {a.pr.outcome ? ` · ${a.pr.outcome === 'merged' ? 'merged' : 'closed'}` : a.stage === 'ci' ? ' · draft, waiting on CI' : ''}
            {a.pr.mergeSha ? ` · ${a.pr.mergeSha.slice(0, 12)}` : ''}
          </p>
        </section>
      )}

      <section className="mc-section" data-testid="mc-timeline">
        <h3>Timeline</h3>
        {!detail ? (
          <p className="muted small">Loading…</p>
        ) : !events.length ? (
          <p className="muted small">No recorded events (older ones expire after 180 days).</p>
        ) : (
          <ol className="mc-timeline">
            {events.map((e) => (
              <li key={e.id}>
                <span className="mc-tl-time" title={new Date(e.at).toLocaleString()}>{relTime(e.at)}</span>
                <span className="mc-tl-actor">{ACTOR_LABEL[e.actor.kind]}</span>
                <span className="mc-tl-text">{eventText(e)}</span>
              </li>
            ))}
          </ol>
        )}
      </section>
    </article>
  );
}

function NewAssignmentDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (missionId: string) => void }) {
  const settings = useStore((s) => s.settings);
  const sessions = useStore((s) => s.sessions);
  const folders = useMemo(() => [...new Set([...(settings?.folders ?? []), ...sessions.map((s) => s.config.projectRoot)])].sort((x, y) => folderName(x).localeCompare(folderName(y))), [settings?.folders, sessions]);
  const leadHarnesses = useMemo(() => (Object.keys(HARNESS_BY_ID) as HarnessId[]).filter((h) => missionSupport(h).lead), []);
  const [projectRoot, setProjectRoot] = useState(folders[0] ?? '');
  const [harness, setHarness] = useState<HarnessId>(() => (settings && missionSupport(settings.defaultHarness).lead ? settings.defaultHarness : leadHarnesses[0]));
  const [variant, setVariant] = useState<IssuePrVariant>('feature');
  const [brief, setBrief] = useState('');
  const [criteria, setCriteria] = useState('');
  const [issueUrl, setIssueUrl] = useState('');
  const [createIssue, setCreateIssue] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // One key per form: a double submit or a retry after an error never starts a second mission.
  const key = useRef(`mc-${crypto.randomUUID()}`);

  // The issue picker reads the project's open issues through a session in it (`git:issues`).
  const issueSession = sessions.find((s) => s.config.projectRoot === projectRoot && !s.archived);
  const [issues, setIssues] = useState<GitIssue[] | null>(null);
  const [issuesError, setIssuesError] = useState<string | null>(null);
  const [loadingIssues, setLoadingIssues] = useState(false);
  useEffect(() => {
    setIssues(null);
    setIssuesError(null);
  }, [projectRoot]);
  const loadIssues = async () => {
    if (!issueSession) return;
    setLoadingIssues(true);
    setIssuesError(null);
    try {
      const list = await invoke('git:issues', { sessionId: issueSession.id });
      setIssues(list.issues.filter((i) => i.state === 'OPEN'));
      if (list.error) setIssuesError(list.error);
    } catch (e) {
      setIssuesError(invokeErrorMessage(e));
    } finally {
      setLoadingIssues(false);
    }
  };
  const pickIssue = (url: string) => {
    const issue = issues?.find((i) => i.url === url);
    if (!issue) return;
    setIssueUrl(issue.url);
    if (!brief.trim()) setBrief(`${issue.title}${issue.body?.trim() ? `\n\n${issue.body.trim().slice(0, 4_000)}` : ''}`);
    if (issue.labels?.some((l) => /bug/i.test(l.name))) setVariant('bug');
  };

  const existingIssueUrl = issueUrl.trim();
  const issueOk = !existingIssueUrl || /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d{1,9}$/.test(existingIssueUrl);
  const canCreateIssue = !existingIssueUrl && variant !== 'investigate';
  const canSend = !!projectRoot && !!brief.trim() && issueOk && !sending;

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    setError(null);
    try {
      const lines = criteria.split('\n').map((l) => l.replace(/^\s*[-*•]\s*/, '').trim()).filter(Boolean);
      const created = await invoke('assignments:create', {
        idempotencyKey: key.current,
        config: { harness, projectRoot, permissionMode: 'plan' },
        brief: brief.trim(),
        variant,
        ...(lines.length ? { criteria: lines } : {}),
        ...(existingIssueUrl ? { issueUrl: existingIssueUrl } : {}),
        ...(canCreateIssue && createIssue ? { createIssue: true } : {})
      });
      useStore.getState().toast('Assignment started: the Lead is planning it.', 'success');
      onCreated(created.missionId);
    } catch (e) {
      setError(invokeErrorMessage(e));
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      title="New assignment"
      width={600}
      onClose={() => { if (!sending) onClose(); }}
      footer={
        <>
          {error && <span className="mc-form-error" role="alert">{error}</span>}
          <Button onClick={onClose} disabled={sending}>Cancel</Button>
          <Button variant="primary" onClick={() => void send()} disabled={!canSend} data-testid="mc-create">
            {sending ? 'Starting…' : 'Start'}
          </Button>
        </>
      }
    >
      <div className="mc-form">
        <p className="muted small">
          Features, bug fixes, and UI changes require a committed .github/vocs-code-policy.json with at least one required check, even without a GitHub issue. After independent review and required checks, a draft PR opens and is marked ready once CI passes. You merge it. Investigations stay local and don’t require this policy.
        </p>
        <Field label="Project">
          <select value={projectRoot} onChange={(e) => setProjectRoot(e.target.value)} data-testid="mc-project">
            {!folders.length && <option value="">Open a project folder first</option>}
            {folders.map((f) => <option key={f} value={f}>{folderName(f)} — {f}</option>)}
          </select>
        </Field>
        <Field label="Pick an existing GitHub issue (optional)" hint={issueSession ? (issuesError ?? undefined) : 'Open a session in this project to list its issues.'}>
          <div className="mc-issue-pick">
            {issues ? (
              <select value="" onChange={(e) => pickIssue(e.target.value)} data-testid="mc-issue">
                <option value="">{issues.length ? `${issues.length} open issue${issues.length === 1 ? '' : 's'}: pick one` : 'No open issues'}</option>
                {issues.map((i) => <option key={i.url} value={i.url}>#{i.number} {i.title}</option>)}
              </select>
            ) : (
              <Button size="sm" icon="search" onClick={() => void loadIssues()} disabled={!issueSession || loadingIssues} data-testid="mc-load-issues">
                {loadingIssues ? 'Loading issues…' : 'Load open issues'}
              </Button>
            )}
          </div>
        </Field>
        <div className="mc-form-row">
          <Field label="Kind">
            <select value={variant} onChange={(e) => setVariant(e.target.value as IssuePrVariant)} data-testid="mc-variant">
              {(Object.keys(VARIANT_LABEL) as IssuePrVariant[]).map((v) => <option key={v} value={v}>{VARIANT_LABEL[v]}</option>)}
            </select>
          </Field>
          <Field label="Lead runs on">
            <select value={harness} onChange={(e) => setHarness(e.target.value as HarnessId)}>
              {leadHarnesses.map((h) => <option key={h} value={h}>{HARNESS_BY_ID[h].name}</option>)}
            </select>
          </Field>
        </div>
        <Field label="What should it do?">
          <textarea rows={4} value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="Fix the login redirect so signed-in users land on /home" data-testid="mc-brief" />
        </Field>
        <Field label="Acceptance criteria" hint="One per line. The Reviewer judges the change against them.">
          <textarea rows={3} value={criteria} onChange={(e) => setCriteria(e.target.value)} placeholder={'Signed-in users land on /home\nSigned-out users still see /login'} />
        </Field>
        <Field label="Existing GitHub issue URL (optional)" hint={!issueOk ? 'A link like https://github.com/owner/repo/issues/42' : existingIssueUrl ? 'No new issue will be created.' : undefined}>
          <input value={issueUrl} onChange={(e) => setIssueUrl(e.target.value)} placeholder="https://github.com/owner/repo/issues/42" />
        </Field>
        {canCreateIssue && (
          <div className="field">
            <label className="field-label">
              <input type="checkbox" style={{ width: 'auto' }} checked={createIssue} onChange={(e) => setCreateIssue(e.target.checked)} disabled={sending} aria-describedby="mc-create-issue-hint" />{' '}
              Create a GitHub issue on Start
            </label>
            <span id="mc-create-issue-hint" className="field-hint">
              When checked, Start sends the brief and acceptance criteria to GitHub to create an issue in the project’s origin repository. Uncheck to start without an issue.
            </span>
          </div>
        )}
      </div>
    </Modal>
  );
}
