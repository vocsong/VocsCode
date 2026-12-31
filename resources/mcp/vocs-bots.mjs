/**
 * Standalone stdio MCP bridge for a bot's conversation. It only relays: the app checks every call
 * against the bot, its projects and what the current turn is allowed to do.
 */
import { createInterface } from 'node:readline';

const text = (description, maxLength) => ({ type: 'string', description, ...(maxLength ? { maxLength } : {}) });
const job = text('Job id, such as job_ab12cd.');
const effort = (without) => ({ type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: `Thinking effort. Leave it out: ${without}. Give one only if the user asked for that level, higher or lower, for this job or as a lasting rule. If the work seems to need more, ask with a card that names the level. Above your own level is refused unless the user wrote to you or chose it on a card.` });
const delivery = { type: 'string', enum: ['steer', 'queue'], description: 'When the job is mid-turn: "steer" (default) interrupts its current turn to send this now; "queue" waits until that turn ends.' };
/** Always in the prompt: Claude Code otherwise keeps MCP tools behind a search, and a bot can't use what it doesn't see. */
const tool = (name, description, properties = {}, required = []) => ({ name, description, inputSchema: { type: 'object', additionalProperties: false, properties, required }, _meta: { 'anthropic/alwaysLoad': true } });

export const TOOLS = [
  tool('start_job', 'Start one outcome in one project. The app creates its worktree, branch and session, and shows the user a live card. Only when the user asked for the work.', {
    project: text('Project name or path from your list.'),
    title: text('Short name for the outcome.', 120),
    brief: text('Everything someone with no context needs: goal, constraints, what done means, the smallest meaningful focused check and mandatory gates. Include optional verification only if the user opted in.', 16000),
    effort: effort('the job runs at the level the user set for you'),
    after: text('Optional. Job id this one waits for; it starts when that job is done.'),
    base: text('Optional. Branch to start from instead of the project default.')
  }, ['project', 'title', 'brief']),
  tool('add_session', 'Open another session in an existing job\'s worktree. Only add an independent reviewer if required or explicitly chosen by the user.', { job, brief: text('What this session should do.', 16000), effort: effort('the session runs at the level the user set for you, or asked for when this job started') }, ['job', 'brief']),
  tool('list_jobs', 'Every open job and where it stands, plus the last few that ended.'),
  tool('read_job', 'One job in detail: its latest replies, changed files and pull request.', { job }, ['job']),
  tool('message_job', 'Send a message to a job\'s session: an answer, a correction or the next step. Steers an active turn by default; pass mode "queue" to wait until the current turn ends. Or, with hold instead of text, leave a job at rest on purpose and say why.', { job, text: text('The message. Leave it out with hold.', 16000), effort: effort('the session keeps the level it has'), mode: delivery, hold: text('Instead of text: why this job rests for now, in a few plain words the user reads on its card, such as "waits until the split of jobs.ts has landed". Sends nothing. It ends with your next message to the job.', 200) }, ['job']),
  tool('stop_job', 'Stop a job where it is: its sessions, and a merge it is waiting for. After this it only merges once the user says so. The work stays.', { job }, ['job']),
  tool('request_merge', 'The pull request is ready at its current commit. The app waits for its checks, then asks the user, or merges if they let the job through before.', {
    job,
    summary: text('One line: what changed and how it was checked.', 1000),
    ask: { type: 'boolean', description: 'true: show the user the merge card in any case, even if they let merges through. For a merge that needs their own word, such as a change of permissions or protected files.' }
  }, ['job', 'summary']),
  tool('finish_job', 'End a job. "done": the work landed or needed no change. "dropped": the user no longer wants it. The app then checks and cleans up, and never removes unmerged or uncommitted work without the user.', {
    job, outcome: { type: 'string', enum: ['done', 'dropped'] }, summary: text('One line on how it ended.', 1000),
    keep: { type: 'boolean', description: 'With done: work that is not merged or committed is meant to stay, such as a local build to try out. Say why in the summary. Leave it out if you are not sure; you are then told what was left.' }
  }, ['job', 'outcome', 'summary']),
  tool('project_status', 'A project\'s branch, open pull requests and open issues.', { project: text('Project name or path from your list.') }, ['project']),
  tool('remember', 'Keep one lasting preference or rule the user gave you. Not project facts, secrets or what happened in one job.', { text: text('The rule, in one or two sentences.', 1000) }, ['text']),
  tool('forget', 'Remove something you remember.', { memory: text('Memory id, such as mem_ab12cd.') }, ['memory']),
  tool('follow_up', 'Wake yourself once later to check on something you can\'t be told about. Job updates and checks already arrive on their own.', {
    in: { type: 'string', pattern: '^[1-9]\\d{0,3}(m|h)$', description: 'How long from now, such as 30m or 2h; at most 24h.' }, note: text('What to check.', 1000)
  }, ['in', 'note']),
  tool('schedule', 'Set up repeating work the user asked for. They can pause or remove it.', {
    name: text('Short name.', 60),
    every: { type: 'string', pattern: '^[1-9]\\d{0,3}(m|h)$', description: 'Interval, such as 2h. Give this or at.' },
    at: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Daily local time, such as 09:00. Give this or every.' },
    task: text('What to do each time.', 4000)
  }, ['name', 'task']),
  tool('list_routines', 'List your repeating routines, including paused ones, with exact ids, names and schedules.'),
  tool('delete_routine', 'Delete one of your repeating routines only on the user’s explicit request. List first, and ask with a card if the match is ambiguous.', {
    id: { type: 'string', pattern: '^r_[a-f0-9]{16}$', description: 'Exact id from list_routines, never a name.' }
  }, ['id']),
  tool('suggest', 'Offer the user one new piece of work, with Start, Not now and Don\'t suggest this. Only something concrete you saw. Up to 3 can be open.', {
    project: text('Project name or path from your list.'), title: text('Short name.', 120), reason: text('What you saw and why it matters.', 1000), brief: text('The brief the job would start with.', 16000)
  }, ['project', 'title', 'reason', 'brief']),
  tool('ask_decision', 'Ask the user to decide something, on a card that stays above their message box until it is answered. It returns at once and never blocks, so use it in updates, check-ins and routines too. The answer comes in a turn of its own. The same question again replaces the open one. Up to 5 can be open. It never approves a merge: use request_merge with ask for that.', {
    question: text('One question.', 300),
    why: text('Why it matters, in a sentence or two, with the facts needed to decide.', 600),
    options: { type: 'array', minItems: 2, maxItems: 4, description: 'The answers to choose from. The user can also write their own.', items: { type: 'object', additionalProperties: false, required: ['label', 'does'], properties: {
      label: text('Short name of the answer, for its button.', 80),
      does: text('Everything that happens if the user chooses it. Hide nothing: the card shows it in full.', 500),
      start_job: { type: 'object', additionalProperties: false, required: ['project', 'title'], description: 'Only if this answer means new work: the one job it lets you start.', properties: { project: text('Project name or path from your list.'), title: text('The exact title you will give start_job.', 120) } },
      effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'], description: 'Only if this answer sets the thinking effort: of that new job, or else of the job this is about.' },
      continue_job: { type: 'boolean', description: 'true: this answer lets the job this is about go on past a limit or a hold, or lets you follow up on an Antigravity job. Needs job. Never set it on an answer such as “leave it”.' }
    } } },
    recommended: { type: 'integer', minimum: 1, maximum: 4, description: 'Number of the option you recommend, counting from 1.' },
    many: { type: 'boolean', description: 'true: more than one may be chosen.' },
    job: text('Job id this is about, if any. The question closes when that job ends.')
  }, ['question', 'why', 'options', 'recommended']),
  tool('withdraw_decision', 'Take back a question that no longer applies.', { decision: text('Its id, such as dec_ab12cd.') }, ['decision']),
  tool('nothing_to_report', 'End an update or check-in the user doesn\'t need to hear about. Write nothing else in that turn.')
];

/** What the session that builds a job gets instead, if the user has the app review that job. */
export const JOB_TOOLS = [
  tool('submit_candidate', 'Say that a commit of this job is ready for review. Call it once everything is committed and your own check passed, then end your turn. It takes no wishes: whether and how the commit is reviewed is the user’s choice.', {
    commit: { type: 'string', pattern: '^[0-9a-fA-F]{7,64}$', description: 'Id of the commit your branch is at, as git rev-parse HEAD prints it.' }
  }, ['commit'])
];
const OFFERED = process.env.VOCS_BOTS_FOR === 'job' ? JOB_TOOLS : TOOLS;
const CHECK = OFFERED === TOOLS ? 'Check with list_jobs before trying again.' : 'Nothing may have been handed over. Say so in your report.';

async function call(name, args) {
  const url = process.env.VOCS_BOTS_URL;
  const token = process.env.VOCS_BOTS_TOKEN;
  const failed = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });
  if (!token || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(url ?? '')) return failed('This bot is not connected to the app. Nothing was done.');
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(110_000),
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ tool: name, args })
  }).catch(() => null);
  if (!response) return failed('The app did not answer. ' + CHECK);
  if (response.status !== 200) return failed('The app refused this call. Nothing was done.');
  const result = await response.json().catch(() => null);
  if (typeof result?.text !== 'string') return failed('The app sent an unreadable answer. ' + CHECK);
  return { ...(result.ok ? {} : { isError: true }), content: [{ type: 'text', text: result.text }] };
}

for await (const line of createInterface({ input: process.stdin })) {
  let msg;
  try { msg = JSON.parse(line); } catch { continue; }
  if ((msg?.id ?? null) === null) continue;
  const reply = { jsonrpc: '2.0', id: msg.id };
  const respond = () => process.stdout.write(JSON.stringify(reply) + '\n');
  if (msg.method === 'initialize') reply.result = { protocolVersion: msg.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'vocs-bots', version: '1.0.0' } };
  else if (msg.method === 'ping') reply.result = {};
  else if (msg.method === 'tools/list') reply.result = { tools: OFFERED };
  else if (msg.method === 'tools/call' && OFFERED.some((entry) => entry.name === msg.params?.name)) {
    // Starting a job can take a while; keep answering other calls meanwhile.
    void call(msg.params.name, msg.params.arguments ?? {}).then((result) => { reply.result = result; respond(); });
    continue;
  } else reply.error = { code: -32601, message: 'Unsupported method' };
  respond();
}
