/** A project's Verification view: which checks it seems to have, by reading it, and what its jobs already show. Runs nothing. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { jobStatus, type BotJob } from '@shared/bots';
import { type Certainty, type CheckKind, type DocumentKind, type FoundCheck, type PolicyState, type ProjectCorrection, type ProjectPart, type ProjectVerification } from '@shared/project-verification';
import { isLiveReview, overallStatus, STATUS_WORDS } from '@shared/review';
import { invoke, invokeErrorMessage } from '../../api';
import { basename, relTime } from '../../format';
import { useStore } from '../../store';
import { endedJobs, sessionsOf, useBots } from '../../store/bots';
import { Badge, Button, Modal, Spinner } from '../ui';
import { ProjectCosts } from './ProjectCosts';
import { VerificationPanel } from './VerificationPanel';
import './bots.css';

const KINDS: Record<CheckKind, string> = { types: 'Types', lint: 'Lint', format: 'Format', build: 'Build', test: 'Tests', e2e: 'End to end', other: 'Other' };
const CERTAIN: Record<Certainty, { text: string; title: string }> = {
  sure: { text: 'Certain', title: 'Its name and what it starts say the same' },
  likely: { text: 'Likely', title: 'Only its name or what it starts points to this' },
  guess: { text: 'A guess', title: 'The tool is set up, but no script starts it' }
};
const DOCUMENTS: Record<DocumentKind, string> = { instructions: 'Instructions', ci: 'Hosted CI', lockfile: 'Lockfiles', hooks: 'Git hooks, none installed by the app' };
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

function policyText(state: PolicyState, file: string, target: string | undefined): string {
  const on = target ?? 'the target branch';
  return {
    'on-target': `${on} has a policy (${file}). It decides which checks a change needs, not this list.`,
    'folder-only': `${file} is in this folder but not on ${on}, so it doesn’t count yet.`,
    broken: `The policy on ${on} (${file}) is broken. That is an error to fix, and no easier one is used instead.`,
    unreadable: `The policy on ${on} could not be read. No easier one is used instead.`,
    none: 'This project has no verification policy.'
  }[state];
}

function Check({ check }: { check: FoundCheck }) {
  const { text, title } = CERTAIN[check.certainty];
  return (
    <li data-testid="project-check" data-kind={check.kind} data-certainty={check.certainty}>
      <b>{KINDS[check.kind]}</b>
      <div>
        <div className="mono">{check.command ?? 'No script starts it'}</div>
        <div title={check.source.detail}>{check.source.file} · {check.source.detail}</div>
        {check.ci.length > 0 && <div>Named in {check.ci.map(basename).join(', ')}</div>}
        {check.caution && <div className="review-warns">{check.caution}</div>}
      </div>
      <span title={title}>{text}</span>
    </li>
  );
}

function Part({ part, checks }: { part: ProjectPart; checks: readonly FoundCheck[] }) {
  return (
    <section data-testid="project-part" data-folder={part.folder}>
      <h4>{part.folder || 'Top of the project'}<span>{[part.name, part.language, part.tool, part.unlisted && 'not in the workspace’s list'].filter(Boolean).join(' · ')}</span></h4>
      {part.unsupported ? <div>{part.manifest} found. The app can’t read the checks of this language yet.</div>
        : checks.length ? <ul>{checks.map((check) => <Check key={check.id} check={check} />)}</ul> : <div>No checks found in {part.manifest}.</div>}
    </section>
  );
}

/** What is already known of one job. Its pull request is only read when that part is opened. */
function Job({ job }: { job: BotJob }) {
  const sessions = useStore((s) => s.sessions);
  const review = useBots((s) => s.reviews?.find(({ jobId }) => jobId === job.id));
  const waits = useBots((s) => s.autoReviews?.jobs.find(({ jobId }) => jobId === job.id)?.waiting);
  const asked = useBots((s) => s.decisions?.filter((entry) => entry.jobId === job.id && entry.state === 'open').length ?? 0);
  const status = review && overallStatus(review);
  const last = review?.rounds.reduce<number>((at, { startedAt, endedAt }) => Math.max(at, endedAt ?? startedAt ?? 0), 0);
  const queued = review?.rounds.filter((round) => isLiveReview(round) && round.status === 'queued').length ?? 0;
  return (
    <li data-testid="project-job">
      <div><b>{job.title}</b> · {jobStatus(job, sessionsOf(job, sessions)).replace('-', ' ')}{job.pr && ` · PR ${job.pr.number}, checks ${job.pr.checks}`}</div>
      <div>{[
        status ? `Review: ${STATUS_WORDS[status]}` : 'Not reviewed', last ? relTime(last) : '', review ? `${review.used} of ${many(review.most, 'review session')} used` : '',
        queued ? `${many(queued, 'review')} in the queue` : waits ? 'Waits for its review' : '', asked ? `${many(asked, 'decision')} waiting for you` : ''
      ].filter(Boolean).join(' · ')}</div>
      <VerificationPanel job={job} />
    </li>
  );
}

function Found({ found, busy, onCorrect }: { found: ProjectVerification; busy: boolean; onCorrect: (change: Omit<ProjectCorrection, 'root'>) => void }) {
  const { git, parts, checks, documents, policy, starter, notes } = found;
  const suggested = (starter ?? []).flatMap((id) => checks.find((check) => check.id === id) ?? []);
  const from = git && found.folder !== git.root ? git.root : undefined;
  return (
    <>
      <section data-testid="project-facts">
        <h4>Project</h4>
        <dl>
          <dt>Folder</dt><dd className="mono">{found.folder}</dd>
          {from && <><dt>Git root</dt><dd className="mono">{from}</dd></>}
          {git ? <>
            <dt>Branch</dt><dd>{git.branch ?? 'None checked out'} · {many(git.worktrees.length, 'worktree')}</dd>
            <dt><label htmlFor="project-remote">Remote</label></dt>
            <dd>{git.remotes.length ? <select id="project-remote" disabled={busy} value={git.remote} onChange={(e) => onCorrect({ remote: e.target.value })}>{git.remotes.map(({ name, url }) => <option key={name} value={name}>{name} · {url}</option>)}</select> : 'None'}
              {git.corrected.remote && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onCorrect({ remote: null })}>Use what was found</Button>}</dd>
            <dt><label htmlFor="project-target">Likely target</label></dt>
            <dd>{git.target ? <select id="project-target" disabled={busy} value={git.target.name} onChange={(e) => onCorrect({ target: e.target.value })}>{git.branches.map((name) => <option key={name}>{name}</option>)}</select> : 'None. There is no commit yet.'}
              {git.corrected.target && <Button size="sm" variant="ghost" disabled={busy} onClick={() => onCorrect({ target: null })}>Use what was found</Button>}
              {git.target && <div>{git.target.why} Changing it only changes what this view reads.</div>}</dd>
          </> : <><dt>Git</dt><dd>Not a Git repository</dd></>}
        </dl>
      </section>
      <section data-testid="project-policy" data-state={policy.state}>
        <h4>Policy</h4>
        <div className={policy.state === 'broken' || policy.state === 'unreadable' ? 'review-warns' : undefined}>{policyText(policy.state, policy.file, git?.target?.name)}</div>
        {starter && (suggested.length ? <div className="project-starter" data-testid="project-starter">
          <b>Suggested to begin with</b>
          <ol>{suggested.map((check) => <li key={check.id}><span className="mono">{check.command}</span>{check.folder && ` in ${check.folder}`}</li>)}</ol>
          <div>Only a suggestion, without authority: it blocks nothing, allows nothing, and the app doesn’t run it.</div>
        </div> : <div>No check was clear enough to suggest one to begin with.</div>)}
      </section>
      <section data-testid="project-checks">
        <h4>Checks found<span>{checks.length ? `${checks.length}, none run` : ''}</span></h4>
        <div>A script that was found is a possible check. It proves nothing until it has run.</div>
        {parts.length ? parts.map((part) => <Part key={`${part.folder}:${part.language}`} part={part} checks={part.unsupported ? [] : checks.filter((check) => check.folder === part.folder)} />) : <div>No project file that the app knows was found.</div>}
      </section>
      {documents.length > 0 && <section data-testid="project-documents">
        <h4>Also there</h4>
        <dl>{(Object.keys(DOCUMENTS) as DocumentKind[]).filter((kind) => documents.some((entry) => entry.kind === kind)).map((kind) => <div key={kind} className="project-row"><dt>{DOCUMENTS[kind]}</dt><dd>{documents.filter((entry) => entry.kind === kind).map(({ file, detail }) => <div key={file}><span className="mono">{file}</span>{detail && ` · ${detail}`}</div>)}</dd></div>)}</dl>
      </section>}
      {notes.length > 0 && <section data-testid="project-notes"><h4>Left out or unreadable</h4><ul>{notes.map((note) => <li key={note}>{note}</li>)}</ul></section>}
    </>
  );
}

export function ProjectVerificationDialog({ root, onClose }: { root: string; onClose: () => void }) {
  const [found, setFound] = useState<ProjectVerification>();
  const [failed, setFailed] = useState<string>();
  const [busy, setBusy] = useState(true);
  const latest = useRef(0);
  const jobs = useBots((s) => s.jobs);
  const mode = useBots((s) => s.autoReviews?.projects.find((entry) => entry.root === root)?.mode ?? 'off');
  const load = useCallback(async (work: () => Promise<ProjectVerification>) => {
    const turn = ++latest.current;
    setBusy(true);
    try {
      const next = await work();
      if (turn !== latest.current) return;
      setFound(next);
      setFailed(undefined);
    } catch (error) {
      if (turn === latest.current) setFailed(invokeErrorMessage(error));
    } finally {
      if (turn === latest.current) setBusy(false);
    }
  }, []);
  const read = useCallback(() => load(() => invoke('bots:project', { root })), [load, root]);
  useEffect(() => {
    void read();
    return () => { latest.current++; };
  }, [read]);
  const own = jobs.filter((job) => job.projectRoot === root && !job.plain);
  const ended = endedJobs(own);
  const shown = [...own.filter((job) => !ended.includes(job) && !job.ended), ...ended.slice(0, 5)];
  return (
    <Modal title={`Verification · ${basename(root)}`} onClose={onClose} width={760} footer={<><span className="muted small">{found && !busy && `Read ${relTime(found.at)}`}</span><span className="spacer" /><Button disabled={busy} title="Reads again. Runs no check." onClick={() => void read()}>Read again</Button><Button variant="primary" onClick={onClose}>Close</Button></>}>
      <div className="project-verification" data-testid="project-verification" aria-busy={busy}>
        <div className="project-mode" data-testid="project-mode" data-mode={mode}>
          <Badge tone={mode === 'off' ? 'neutral' : 'blue'}>{mode === 'off' ? 'Advisory' : 'Managed'}</Badge>
          <span>{mode === 'off' ? 'The app only reads. Every model call, script and change needs you first.' : `Jobs here are reviewed by themselves${mode === 'repair' ? ', with one repair' : ''}, as you agreed in a bot’s settings. Nothing else runs by itself.`} Opening this view ran, installed and sent nothing.</span>
        </div>
        {failed && <div className="callout warn" role="alert">{found ? 'That didn’t work, so this is from before. ' : ''}{failed}</div>}
        {!found && busy && <div className="row gap8"><Spinner size={14} />Reading the project…</div>}
        {found && <Found found={found} busy={busy} onCorrect={(change) => void load(() => invoke('bots:projectCorrect', { root, ...change }))} />}
        {shown.length > 0 && <section data-testid="project-jobs"><h4>Results of its jobs</h4><ul>{shown.map((job) => <Job key={job.id} job={job} />)}</ul></section>}
        <ProjectCosts root={root} />
      </div>
    </Modal>
  );
}
