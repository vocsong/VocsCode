# Vocs Bots: teammates that own jobs

Status: built, waiting for the owner's test · 26 December 2026 · replaces [Vocs Bots v0.4](2026-12-04-vocs-bots.md)

A bot is a named teammate above sessions. You talk to the bot; it opens the sessions and worktrees a request needs, follows them up, asks you when it must, and the app cleans up when the work ends. Today every session leaves a worktree somebody has to remember: on the owner's PC 77 of 96 extra worktrees belong to no session, so Housekeep cannot remove them.

## Settled decisions

From the owner:

1. A bot is a persona for one area of work. Creating one includes choosing its harness and model. It keeps its own memory and covers one, several or all projects.
2. Bots are a third sidebar list beside **Projects** and **Recent**.
3. A bot manages its sessions and worktrees end to end. You only talk to the bot.
4. **A bot always asks before merging.** A per-bot switch, or your go-ahead for one job, changes that.
5. New bots start on **Jobs and suggestions**: they finish approved work unprompted and suggest new work, but never start new work or merge without you.
6. The owner delegated the remaining choices. They are the defaults below.

Defaults:

- **Access.** A job has the same access as an ordinary session in the bot's permission mode. This replaces the v0.4 rule that bots stay blocked until isolation is proven. Separate bots are roles, not a security boundary.
- **Harnesses.** Claude and Pi. The app blocks automated turns on Antigravity, and Cursor and Codex exec cannot call the bot's tools.
- **The chat reads, jobs write.** A bot's chat can read files and call its own tools. The app refuses every other change at dispatch, whatever the bot's permission mode. It runs in a folder of its own, outside every project, so no project's instructions apply there; each job follows its project's.
- **Ordinary sessions underneath.** The chat and every job session is an ordinary session tagged with its bot, so the transcript, approvals, restart and search work as they do elsewhere. They stay out of Projects and Recent, and external controllers cannot see them.
- **One conversation per bot.** Starting it fresh keeps the memory.
- **The chat reads like a chat.** It shows messages, cards, questions and approvals, and one quiet line while the bot works. Tool steps, reasoning, turn footers and the updates the app sends the bot stay in the transcript but out of sight; **Show details** (the eye in the header, or the View menu) brings them back until the app closes. This is a view only: what is saved, searched, exported and sent to the model is the same. Job sessions and ordinary sessions keep the full view. Claude and Pi don't mark which text is commentary, so text is left out only when it is plainly an announcement ("I'll check…") that the bot went on to answer. In doubt it is shown.
- **One message at a time.** In a bot's chat and in its jobs' sessions every message starts a turn of its own. The app holds one that comes during a turn until that turn is over, and ends the turn first if you steer. Handed to a harness in the middle of a turn, nobody could tell when a message is read, on whose authority, or whether the session is free: Claude Code looks idle until the next turn says its first word.
- **Limits.** Three jobs work at once per bot; the rest queue.
- **Effort.** Jobs run at the level you set for the bot, or at the app's default if it has none. The bot leaves the level out unless you asked for one, higher or lower, for that job or as a lasting rule it remembers. One that thinks a job needs more says why and asks.
  - *What the app enforces.* A level above the bot's own is accepted only in a turn that answers you. An update or a routine can't raise it, not even on a remembered rule. Nor does an answer on a question card count, because the turn it comes in is still the update's: the bot ends its turn with the question, and what you write back starts one that answers you. If neither the bot nor the app has a level, there is nothing to compare with, and any level counts as more.
  - *What it can't.* Whether you really asked, in a turn that answers you, and whether you asked for a lower level. Those are instructions only, which is why the card names a level that differs.
  - *When you change the setting.* A queued job without a level of its own takes the new one when it starts, because the level is read then and saved with its session; the same goes for the app's default. Jobs that already run keep theirs, so nothing changes under a turn; another session opened in one takes the new level. A level saved with a job, also by an earlier version, stays.
- **No preview flag.** Nothing runs until you create a bot. Profiles made in the v0.4 preview are carried over.
- **Remote branches stay.** The app removes local worktrees and branches only.
- **Repeating work.** You can ask a bot for a schedule, which runs with your authority. A follow-up it sets itself runs with none.
- **Order.** A job can wait for another, and can start from a branch other than the project's default.
- **Showing and holding are two things.** Whatever a job has running in the background is shown on it, for as long as it runs. Only work that will report back holds a working place, a message, the end of a job or a merge; a command that has run for two minutes, such as a server, holds nothing any more.
- **The app watches, no model does.** Once a minute it looks at the open jobs with what it knows anyway: events of their sessions, what they have in the background, and what their processes do. A model runs only when a bot is told of something, once for each standstill. The limits are below.
- **A bot's hours don't hold that back.** Hours are for check-ins, which the bot starts by itself. A standstill is about work you started, and updates on that come at any time, as they do for a job that finishes. Updates **Off** holds back both.
- **Usage limits.** A limit that resets is a wait, not a failure. It belongs to an account (a harness and the provider its model comes from) or to one model on it, so everything there waits together and other providers carry on. Claude Code and Pi count as separate accounts even when you signed in to both with the same one. The app does all of this in code, without asking a model.
  - *When.* What the harness reports as data counts first. Otherwise the few known messages are read, strictly and with their time zone. A time that isn't stated in full stays unknown: the app then tries after 15, 30, 60 and 120 minutes, then every 4 hours, and says so. Your own attempts in between don't make that longer. After 8 days it is your move. It goes on 1 to 2 minutes after a reset, one thing every 15 to 30 seconds, and interrupted jobs go before the bot's news and before new jobs.
  - *Not Routines.* Routines have a timer too, but each one is an entry in your list, sends one prompt to one session, counts towards 20 per session, and is thrown away if it came due while the app was closed. A pause needs the opposite of each. It is saved with the bots instead, and the clock is looked at every 10 seconds, so sleep makes no difference.
  - *Updates off.* Jobs still continue by themselves: you approved the work, and that setting is about when the bot speaks up. Its own news still waits until you write. Something you wrote that was refused is answered, because you asked.
  - *No new authority.* What is told again after a reset counts as an update: it starts no work and approves no merge. A request to start something is asked about again.
- **Bounds.** Check-ins look at a bot's first five projects. A bot keeps up to 100 memories. Ended jobs stay listed for 90 days.

## Behaviour

| ID | Starting state | Action | Expected outcome |
| --- | --- | --- | --- |
| B-01 | No bots | Create one with a name, role, harness, model and projects; restart | The bot and its memory persist; no process runs until you write to it |
| B-02 | Bots tab | Select a bot | Its chat opens in the normal session view with Jobs and Memory in the side panel; its sessions are absent from Projects and Recent |
| B-03 | Bot chat | The bot tries to edit a file or run a command there | Refused before it runs, in every permission mode; reading and the bot's own tools work |
| B-04 | Bot covers project A only | It starts a job in project B | Refused; no session or worktree is created |
| B-05 | Bot chat | The bot starts a job | One worktree, branch and session; a live job card in the chat; the job session starts on the brief, at the bot's own effort unless you asked for another (B-44) |
| B-06 | Three jobs working, or the job itself is at work | A fourth starts, or the bot follows up | A fourth job or a slot-blocked follow-up waits until a slot frees. When the job itself is mid-turn, `message_job` steers by default—interrupting the active turn and delivering into its session right away—while `mode: "queue"` waits until that turn ends, in order, even after a restart; pending user approvals, app-managed compaction and usage-limit pauses are never interrupted. In a plain folder jobs take turns, because no worktree keeps them apart. A job that is stopped or crashes gives its slot back, whatever its harness says about it. A job that could not start keeps its brief until it has it, and waits for you |
| B-07 | Job session finishes, fails or asks something | — | The bot is woken once with every pending update; you get no notification from the job session itself. A permission prompt goes to you in the bot's name, because only you can answer it. A crash wakes it with the error. If Vocs Code closed while a job was at work, the bot hears that after the restart, so it can carry on; a job that had not said anything yet starts again by itself, one that had begun on its brief is not given it again, and one you had just stopped stays stopped. A stop counts from the click on; if it can't be saved you are told, the job still stays stopped, and the app tries to save it again. What you write in a job's own session is passed on with its report. A server the agent left running doesn't hold the news back: after two minutes the bot hears of both. Other work in the background does, and so does the turn the agent takes by itself once that is done |
| B-08 | You are mid-conversation with the bot | A job finishes | The update waits until the bot is idle; your turn is not interrupted |
| B-09 | A wake finds nothing worth saying | The bot reports nothing | No notification or unread mark |
| B-10 | The same check fails three times, or ten automatic follow-ups pass without you | The bot tries again | The app refuses further automatic work on that job and marks it **Needs you** |
| B-11 | A job's PR is ready | The bot asks to merge | A merge card appears in the bot's chat; nothing merges without your click |
| B-12 | You let one job through (**Merge when ready** on its card, or a message that says only that, such as "merge it"), or turned the switch on | The bot calls it ready and checks pass on that head, or none appear within 90 seconds | The app merges that exact head. Until then the card says so, and **Ask me first** takes it back. A changed head, a failed check or a job at work again goes back to the bot; a pull request GitHub blocks, or one with comments that can't be read, falls back to asking, and so does one GitHub can't make up its mind about for ten minutes. While GitHub can't be asked, nothing merges |
| B-13 | A merge is waiting, or being prepared, that needs no click from you | You stop the job, press **Ask me first**, write "don't merge" (to the bot or in the job's session), dismiss its card, stop the bot, change its role, memory or settings, or write anything else, to it or to the job; or a review (in the conversation, as a summary or on a line), commits the job didn't report or more work on the job come in | The first four make the job ask from then on, even with the switch on. Everything else puts the merge on hold: it goes ahead only if the bot, having read it, asks again. So does a restart, after which the bot also hears what you wrote that hadn't reached it. All of this counts until the moment GitHub gets the merge, and the app says so if you come too late. The bot has no way to claim that you allowed a merge |
| B-14 | PR merged, nothing extra locally | — | Sessions archived, worktree and local branch removed, without anyone asking. The bot hears that it merged right away, and how the clean-up went once that is over. Commits that landed as a squash stay restorable under Leftovers for 30 days, since the squash is a different commit |
| B-15 | Job dropped, or its PR closed | — | Every branch and uncommitted file it had, staged versions included, is kept for 30 days, then the worktree and branches go; **Restore** brings each back. In a plain folder its changes stay |
| B-16 | Uncommitted files, commits that never landed, or another session in the job's folder | The job ends | Nothing is removed. The job says what is kept, and whether you have to do anything about it: see [When a job needs you](#when-a-job-needs-you). The bot hears the same sentence, and settles it or asks you |
| B-17 | Cleanup is interrupted at any step | Restart | It resumes from the recorded step and never repeats or guesses at a finished one. One that goes three minutes without getting anywhere stops, holds up no other job, and is tried again a few times before it asks for you; however long it takes, one that still gets somewhere is left to finish |
| B-18 | An agent made its own worktree during a job | The job ends | It is cleaned with the job if that job's transcript shows that it made it. Work in it that is neither merged nor in the job's own branch keeps the job like its own does (B-40), and asks for nothing. One it only listed or mentioned is left for review |
| B-19 | You return after 30 minutes away, or a job lands | Facts changed since the last check-in | One read-only check-in, at most every 4 hours and inside the bot's hours; it may suggest one thing |
| B-20 | Same, but nothing changed | — | No model runs |
| B-21 | A suggestion is shown | Start / Not now / Don't suggest this | Starts it as your request / hides it / hides it and adds an editable memory |
| B-22 | A check-in is running | The bot tries to start, continue or merge work | Refused, also when you are typing in a job's session meanwhile |
| B-23 | Old worktrees exist | Review leftovers | Each shows what it holds; only ones proven to hold nothing unique and not used in the last day are preselected; sessions of another copy of the app count as in use. Removal is your click, and whatever isn't in the project as commits can be brought back for 30 days |
| B-24 | An update is waiting | The bot's turn fails, its harness can't start or crashes, or the app closes midway | It stays unread and is told again after 1, 5 and 15 minutes, then with your next message; a finished turn is never repeated |
| B-25 | A bot with a running conversation | You change its role, memory or projects | Its next turn knows, in the same conversation. A turn under way finishes first. It is told of the change before it does anything more, and can't merge without asking you |
| B-26 | You wrote to the bot | It thinks, reads, searches or starts a job | One line in plain words says what it is doing and changes in place, with no path, address, count or tool name. It goes when the reply is there, and nothing jumps. How its jobs are doing stands above the composer, and the line doesn't repeat it |
| B-27 | A turn ended | It finished; you stopped it; it failed; it had nothing to report | Only the messages and cards; the reply so far, or a small "Stopped" if there was none; one plain sentence saying what went wrong; nothing at all |
| B-28 | A bot's chat, old or new | **Show details**, then **Hide details** | Every step, thought, turn footer and app update appears, then goes again |
| B-29 | Bots with jobs | Look at the Bots tab, or select a job there | Each bot is a branch of one tree, with its open jobs under it: a mark, the title and one short state, the same as in the strip above the bot's composer. Those that need you come first, then the newest; while the pointer moves over the list they keep their places. A job opens the session its card opens and is the selected row. One without a session shows as waiting and opens its bot's chat. The last 20 ended jobs are behind a closed **Ended** row and open from the archive. A bot is unfolded while it has open jobs, until you fold or unfold it yourself, which is remembered; folded, it still counts what needs you and stands for the open job. The arrow keys work as in any tree, Ctrl+Arrow walks the bots and the jobs shown, and Ctrl+Shift+Arrow goes from bot to bot. There are no actions here, and jobs stay out of Projects and Recent |
| B-30 | A job ended its turn with a command or a subagent still running in the background | Vocs Code closes, crashes, or is ended by Windows, and starts again | The bot hears once what was running, that it may not have finished, and that it can message the job. Nothing claims that it died: it can outlive the app. Before the agent goes on it is told to check what is done and what still runs. Nothing is said about work that had ended or that you had stopped. With updates off the job shows **Needs you** instead of looking idle, until it works again |
| B-31 | Jobs, bots or ordinary sessions are at work, or have something in the background | You close the window | It asks first and names up to three. **Keep it open** is the default. **Close when they are done** shows that it waits, can be called off, and closes after 20 quiet seconds. If all that is left needs your answer or may never end, it says so and asks again after a minute, or after ten if you knew that when you chose to wait. Nothing is asked when nothing runs, when Windows shuts down or signs you out, when an update installs, or in automated runs. If the window can't show the question, a system dialog does |
| B-32 | You stopped a job, and the app has not got that on file yet, such as right after a restart | You write to its bot | The job's line says that it was stopped, not that it waits for the bot, in your message and in what the bot's tools show. What it said until then comes with your next message and wakes nobody |
| B-33 | A job's turn is over | Something of it still runs in the background; or nothing does | The card, the strip above the composer and the sidebar say the same: **In background** and for how long, with the command's name and the last activity where there is room. That is so for a server too, which still holds nothing. With nothing running it says who acts next: **With the bot** until the bot has read the report, then **Waits for you**, unless the bot holds it (B-64). Something that detached itself, which no harness tells of, is named there too (**Still running**), but nobody hears when it ends, so it is still somebody's move. The last activity is the last event of its sessions or the last thing their commands did. No progress is made up |
| B-34 | An open job of a bot whose updates are on | It stands still: a turn or a background command without a sign of life, background work that is over without a turn after it, or nothing running with nobody at it | Its bot is woken once and told what was seen and for how long, never that the job is dead. The job shows **May be stuck** while a turn or command stays quiet, and otherwise who acts next. The bot looks, and may message it within the limit of B-10, or says nothing. Each kind is told once for a session until its next turn. This never holds up a merge |
| B-35 | An open job | It is quiet for a good reason: a build that prints nothing but works, a server, a timer; an open pull request, a question to you, a reminder the bot set, a message on its way; you stopped it; the PC slept; or whether it works can't be read | Nobody is woken and no model runs |
| B-36 | A standstill, with updates **Off**, outside the bot's hours, or told before a restart | — | Off: nobody is woken, the job shows it, and you get the same notification as for any other update. That nothing runs is no news then, because the job says so by itself. Outside the hours: as in B-34. After a restart: not told again |
| B-37 | A job or a bot is refused because the model's usage limit is reached | The limit resets, also while the app is closed or the PC sleeps | Until then the card, the strip and the bot's chat say "Paused: usage limit · continues at 1:50 AM" in your time, and the sidebar "Paused until 1:50 AM". It is no error, no **Needs you**, and no news. Then each interrupted job goes on in its own session and worktree, told what happened and to check what is done first. The bot gets what waited once, in one go. Refused again, it waits for the new time, and none of it counts against the job. A job you stopped or dropped, or one that waits for your answer, stays where it is, and nothing of a paused job is merged |
| B-38 | An account is paused | You write to a bot or a job; press **Continue now**; press **Don't continue**; a new job or a routine comes due | Your message is always tried, and if the model answers, everything on the account goes on. The job, or everything the bot has waiting, is tried at once. It stays paused after the reset until you continue it, and until then its bot can't merge it, call it done or give it another session by itself. A new job waits as "Queued · usage limit", and a routine is kept and done once |
| B-39 | Paid credits ran out or a spend limit is reached and no reset is known, or a limit has lasted 8 days | Look at the job | It shows **Needs you** and what to do. The app buys nothing and never switches model or account |
| B-40 | A job ended with commits that aren't merged, such as a build to play with | Look at the bot | The job stands under **Ended** as **Work kept** and says how many commits are kept, and where. It counts nowhere as needing you, isn't above the composer, and is listed before the other ended jobs, so it is never cut off. The bot can say with `keep` that uncommitted files, or a build that Git ignores, stay on purpose too. Without that it is told what was left, and decides whether to ask you |
| B-41 | A job holds work | **Remove kept work**, or **Remove work** | You are told exactly which folders, branches, commits and uncommitted files go, and that a restore point keeps the commits and files for 30 days. Only then are they removed, and **Restore** brings them back. If something is in the way, you can still keep it, and a commit or file added or changed since you chose is never removed: you are asked again. The one thing the app can't notice is a change inside a folder that Git ignored before, such as `node_modules`. A bot can't remove any of this, also when you ask it to: it points you to the card, which names what goes |
| B-42 | A job was forgotten with uncommitted files | **Keep work** | It becomes **Work kept**, and nothing is asked about it again |
| B-43 | A clean-up saved by an earlier version as needing you | The app starts | It gets the state and words above. No file is migrated, and an earlier version can still read what this one saves |
| B-44 | A bot with an effort setting | A job, another session or a message comes without a level; also from a suggestion or a routine | The job or session runs at the bot's setting, or at the app's default without one; a message leaves the session's level alone. After you change the setting, queued jobs without a level of their own follow it, and running ones stay as they are |
| B-45 | The bot asks for a level above its own | In a turn that answers you; in any other | Accepted; refused before anything is started, opened or sent, with the reason and what to do instead |
| B-46 | A job, on its card in the chat or in the Jobs panel | Look at it | It names the level its sessions run at, such as "medium", and "high (bot: medium)" where that is not the bot's own. Nothing where the model takes no effort or the level isn't known. The strip and the sidebar leave it out, to stay short. The bot's instructions, its tools and its settings all say the same |
| B-47 | A bot or a job in the Bots list | Drag it onto a pane, Cmd+click it (Ctrl+click on Windows and Linux), or choose **Open to the side** | It opens beside what is on screen, exactly as a session does: an edge splits, the centre replaces, one already on screen changes places. A bot without a conversation gets one first, but is not dragged; a job without a session is not dragged either, and leads to its bot. An archived bot does neither. The row of what the other pane shows has a quiet mark, in Standard and Zen. **Start fresh** puts the new conversation in the pane of the old one and leaves the other pane as it is |
| B-48 | A job with a second session, such as a reviewer, whose first session is gone | The bot follows up, a message or a usage limit was waiting, or the app restarts | The job remembers which session does its work (`builderSessionId`, always the first of `sessionIds`), and follow-ups go there or nowhere. The message stays with the job, which shows **Needs you**; the bot is told the same. Writing to the bot does not hide that; stopping or dropping the job settles it, and `add_session` works as before. A file from a version without the field reads the first session as that one, also if it no longer exists. If several sessions turn up for a job that has none on file, none is picked |
| B-49 | The saved bots file, `bots.json`, is empty or no JSON | The app starts | The last good copy is loaded and you are told once how old it is and that newer changes may be missing. The damaged file stays beside it under a new name. Nothing starts, is sent, merges or is cleaned up by itself: see [When the saved bots are damaged](#when-the-saved-bots-are-damaged) |
| B-50 | `bots.json` is from a newer version, has a shape this one doesn't know, or can't be opened because of a lock or permissions; or the copy can't be used either | The app starts | As before there was a copy: the Bots tab says so, every change is refused, and neither file is touched |
| B-51 | A Claude job that is done and has a commit | Choose **Review** on its card | You see first what it costs and where the code goes, and give your criteria, one per line; a list in the job's task is suggested. Then one fresh session looks for defects and broken rules (Standards) and, if there are criteria, a second one checks each of them (Spec). Each reads that commit in a copy of its own, can do nothing else and never sees the other's result. With your leave, what both found goes once, in one message, to the session that built it, and the result is rechecked: 2 rounds, 5 planned sessions and 9 at most, and past that only if you allow it. Other criteria for the same commit only bring Spec back. The card shows the result, the model that was reported, its family, and what the pull request still lacks. It is advice: merging works as before. Any other harness says why it is not reviewed. See [Native background review](2026-12-30-native-review.md) |
| B-52 | A job has something running in the background | Choose **Stop**, which is there for as long as something of it runs, or ask its bot to stop it | From the click on, neither the app nor its bot sends it anything. Its sessions stop, then what they started ends, with its children. Nothing else does: not what you run in a terminal tab, not another session's work, not the same program started by you, not a browser or an editor the job opened. What would not end, can hold a window of yours, or can't be proven to be the job's, runs on and the card names it (**Still running**). If the app can't read what runs, it ends nothing more and the card says that. A turn that ends, an interrupted session and a usage limit end nothing. See [What Stop ends](#what-stop-ends) |
| B-53 | A job is finished or dropped, or its kept work removed, while a browser, an editor or a terminal tab of its sessions is open | It is cleaned up, also after a restart | What is proven to be the job’s work ends, by the same rule as Stop. The rest stays open. If nothing holds the folder, it goes as usual. If something does, the folder stays whole and the card names what is still open. See [What cleaning up ends](#what-cleaning-up-ends) |
| B-54 | A bot's chat or job at or over its context limit | Its turn ends, or a message waits for it | Older messages are summarised first, once, then the message goes out. No report or notification comes of it. Still over afterwards: one note, and no further try until it has grown |
| B-55 | A job's pull request was merged, by the app or by anyone on GitHub | The job ends | The app brings your local copy of the pull request's target branch up to date in the project folder, and the job's card says whether that worked and why not. The bot reads the same words. Nothing waits for it, it asks nothing and doesn't wake the bot. See [After a merge](#after-a-merge) |
| B-60 | A bot needs the user to decide something, in any turn | It calls `ask_decision` | A card waits above the message box, together with open merges and questions of its jobs, and the bot goes on. Up to 5 are open; the same question replaces the old one; one about a job closes with it. The sidebar counts them as “Needs you” |
| B-61 | A question is open | Choose an option, or write your own answer | The bot hears it once, in a turn of its own that counts as the user's, also after a restart. A chosen option lets it start the one job it names, use the effort it names, or let the job it is about go on past a limit or a hold, if its card says so. Nothing is merged, and no setting or permission changes. **Dismiss** answers nothing, and the bot can't ask it again by itself |
| B-62 | Merges are let through | The bot calls `request_merge` with `ask` | The merge card comes all the same, also after new commits or failed checks. Only **Merge when ready** on the job’s card takes that away |
| B-63 | A bot tells the user to reply with a phrase, in a turn of its own accord, with no card open | That turn ends | The app reminds it once to use a card |
| B-64 | A job is at rest, and waits for something its bot will hear of, such as another job landing | The bot calls `message_job` with `hold` and a short reason | The card, the list and the bot’s own tools say **On hold by the bot** with that reason. It is not counted or sorted among what waits for you. Anything that goes on in the job, a stop or a merge request ends the hold. A job that is at work, needs you or has not started can’t be held. If the bot can’t go on by itself, such as with its updates off, the card says **Waits for you** and why |

### How large a conversation may grow

A bot has two limits, in **New bot** and in its settings: one for its chat (250k tokens unless you choose another) and one for each of its jobs (300k). Bots saved without them use the same values. **Same as the app setting** goes by Settings → Session defaults, as ordinary sessions and reviewers do.

- The app looks between turns: once a turn has ended well, and again right before a message is handed over. At or over the limit it has the harness summarise older messages first. What is waiting then stays in the app and goes out afterwards, in order. That compaction is no turn, so nobody takes it for a job's report.
- It never starts during a turn, a question or an approval, after a stop, or while a usage limit keeps the account waiting. While something runs in the background it waits for the next message.
- If the first turn afterwards is still over the limit, one note says so, and the app tries again only once the context has grown by another fifth of the limit. A failed attempt is tried once more, then the same applies.
- A limit at or above the model's own window counts as 80% of that window.
- Claude Code also gets the limit, for a single turn that grows past it. It reads its `autoCompactWindow` setting only at its start, so the app sets `CLAUDE_CODE_AUTO_COMPACT_WINDOW` through its live settings, larger by what Claude Code keeps free. If it reports another size, the log has one warning. Pi and Antigravity are not told: one long turn there can pass the limit.
- The limits are saved beside the bots in `bots.json`, not in them: earlier versions refuse a file with an unknown field in a bot. They read this one, use no limits, and drop them at their next save.
- What is kept: the bot's role and memory, a job's rules and its original brief are given to the harness apart from the conversation, and the state of open jobs comes with each message you write. A session added to a job has the brief it was opened with. Antigravity has no such place, so there they stand in front of each message from the bot. What can get lost is detail from the messages since, as far as the summary leaves it out.

### What Stop ends

`endStarted` in `src/main/process-tracker.ts` decides it, never by a name or a port. A process is the job's if it was seen under the job's harness, or if Windows says that it belongs to the session's Job Object, which also holds what detached itself. A PID counts only together with its creation time. What an earlier run of the app recorded for the session counts too, if that run was a version that marked what it had only inferred.

**Programs with a window.** If a job opens a page or an editor and yours is not running yet, that program becomes the job's, with your tabs and files in it. So the app leaves every program that shows a window or is made for the desktop, with all it started, even after that program has closed. A console window doesn't count, and neither does a browser told to run without a window (`--headless`), unless it shows one after all. If the app can't tell, it leaves the program. It looks right before it ends anything:

| System | How it tells |
| --- | --- |
| Windows | A visible window, or a program file marked as one for the desktop |
| macOS | It runs from an app bundle (`.app/Contents/MacOS`) |
| Linux | It has loaded X11, Wayland or GTK |

How long it takes: the look before the agent is stopped takes about 30 ms on Windows and is given up after half a second. The rest is how long the agent takes to close, and about 0.4 seconds for what it left.

Until that is over the job keeps its folder: its sessions keep their writer lease, though their harness is gone, and the next job for the same folder waits. What won't end holds nothing after that. A review of the job is stopped first, by itself: its session is not one of the job's, so neither ends the other's processes.

Known limits:

- The app can't tell your browser from one the job opened to test with, such as Electron in a test run. Both stay, and the card names them.
- A program that shows its first window in the moment between that look and the end of it, and isn't marked as one for the desktop, is ended. So is one on macOS that has no app bundle.
- A program that opened and closed again between two looks was seen by nobody. What it left behind counts as the job's.
- Between the last look and the end of a process lie some milliseconds. A process that ends just then and whose number goes to another at once can't be told apart.
- What closes by itself when the command that opened it ends, such as a browser driven over a pipe, still does. So does what the agent takes down with itself when it is stopped, as before.
- Something that detached itself is left alone and named if you had a terminal tab open in the same session, or the job had opened a program with a window, unless it was seen under the harness before: the tab is in the same Job Object, so it could be yours.
- So is something known only by the number of a parent that is gone, since that number may have been used again.
- On macOS and Linux there is no Job Object. What detached itself before the app ever saw it, which looks every ten seconds and right before it stops the job, is not known to be the job's: it runs on, and the card can't name it.
- Ending is by force on Windows. On macOS and Linux a process gets 1.5 seconds to end by itself first.
- The agent's own processes are never listed as work of a job. They are told by who started them, not by their name, so another agent that a command of the job started is listed. A second process of the same agent, right under it, is taken for its own helper and is not. Stop ends it all the same.

### What cleaning up ends

The same as Stop, by the same code: `endStarted` is asked to end what the job left only once its sessions are stopped and nothing speaks against removing its folder. If the app can’t read what runs, it ends nothing and goes on.

A program or tab that was left can hold the folder. Windows then refuses to move it aside, which comes before anything is deleted, so it stays whole. The app tries again after 10 seconds, 1 minute and 5 minutes, and once more when it starts. Meanwhile the card says "A program still has its folder open. Still running: code, the terminal tab “PowerShell” in its session. Close what uses it. The app tries again by itself." After the last try the job needs you, and the card ends with "then choose “Clean up again”".

**A terminal tab whose shell stands in the folder** stays open. On Windows it holds the folder, so the card names the tab; close it, or change to another folder in it. On macOS and Linux nothing holds a folder: it goes, and the shell stays open in a folder that is no longer there.

Known limits:

- The card names all that the job’s sessions left open, not which of it holds the folder. A program or tab the app doesn’t know of, such as one you started elsewhere, isn’t named.
- An editor that doesn’t hold the folder stays open with your unsaved text, but the file’s folder is gone: save it somewhere else.
- Once the folder is gone, the card of the ended job doesn’t name what stayed open. The Processes panel does.

### When a job needs you

**Needs you** means that you have something to decide or do, and the card says what in a sentence. Everything else is calm: it isn't counted in the strip, the sidebar or the Bots tab, has no warning colour, and stands with the ended jobs. The sentences are in `src/main/bots/cleanup.ts` and `jobDetail` in `src/shared/bots.ts`; the card and the bot get the same one.

A job that has ended:

| What is in the way | You have to act | What the card says |
| --- | --- | --- |
| Commits that aren't merged | No | Work kept: "Not merged: 11 commits are kept in its folder and branch." |
| The same, but the job was merged before, or you had approved its merge | Yes, unless the bot or you said to keep it | "2 commits came after the merge and are not in main. Choose whether to keep or remove them." / "This was to be merged, but 2 commits are not in main. Ask the bot to merge them, or choose to keep or remove them." |
| Only files that Git ignores, such as a build, and the bot or you said to keep them | No | "Its folder is kept, with files that Git leaves out, such as a build." |
| Something was added after you chose to remove the work | Yes | "Something was added after you chose to remove this. Choose again whether to keep or remove it." |
| Files that were never committed | Yes, unless the bot or you said to keep them | "2 files were never committed: a, b. Choose whether to keep or remove them." |
| Another session uses its folder, or its branch is open in another folder | No: the app cleans up once that is over. Yes if you had asked to remove the work, since what is there may have changed by then | "“My look” still uses its folder. It is cleaned up once that session is archived." / "… Archive that session, then choose “Clean up again”." |
| A program has a file open; the folder keeps changing; the project, its folder or the drive can't be read; anything unforeseen | Only after the app tried again by itself after 10 seconds, 1 minute and 5 minutes | "A program still has app.exe open. Close that program, then choose “Clean up again”." What the job’s sessions left open is named: see [What cleaning up ends](#what-cleaning-up-ends) |
| The folder doesn't respond | The same | "Its folder doesn’t respond. Restart Vocs Code to finish the clean-up." |
| A merge or rebase is half done | Yes | "… Ask the bot to finish or cancel it." |
| The work is to be removed, but the folder is locked; another copy of the project, another Git project or submodules lie inside; its uncommitted files are too big for a restore point | Yes, trying again changes nothing | What to unlock, move or delete |

A job that has not:

| What happened | You have to act | What the card says |
| --- | --- | --- |
| A session asks a question or for permission | Yes | "It has a question. Open its session and answer it." |
| The bot asks to merge | Yes | "Ready to merge · PR 12 · confirm or dismiss it on its card in the chat" |
| It could not start | Yes. No if you stopped it before it began | What went wrong, and "Choose “Try again”, or drop the job." |
| The same check failed three times, or ten follow-ups passed without you | Yes | What happened, and "Tell the bot how to go on." |
| Something is still to go to the session that did the work, and that one is gone (B-48) | Yes | "The session that did this work is gone. What was still to be sent to it is kept, and went to no other session. Tell the bot how to go on." |
| The app closed on it and updates are off (B-30) | Yes | "… Write to the bot to carry on." |
| A usage limit without a known reset (B-39) | Yes | As in B-39 |
| It was loaded from an older copy (B-49) | Yes | "This was loaded from an older copy, so it is on hold. It may have gone on or ended since. Tell the bot how to go on." One that had not started: "… so it did not start by itself. … Choose “Try again”, or drop the job." |

### When a job stands still

The limits are in `STALL` in `src/main/bots/watch.ts`. A needless wake costs a turn, so each is well past what the same thing takes when all is well.

| What | Limit | Why |
| --- | --- | --- |
| A turn without a sign of life | 30 minutes | Models think for minutes, and Claude Code stops a command in a turn after ten by default |
| A background command or helper without a sign of life | 60 minutes | Builds and downloads can be quiet for long, but they use the processor or start something |
| Background work is over, nothing else happens and no turn follows | 5 minutes | An agent goes on within seconds; the rest is room for an overloaded model |
| Nothing happens and no harness tells of anything running, and the bot did nothing with the last report | 30 minutes | Long enough for you to read and answer |
| Time between two looks that counts as sleep | over 5 minutes | The app looks every minute, so the PC slept, and nothing could happen meanwhile |

A sign of life is an event of the session, or one of its own commands using a tenth of a second of processor time, starting or ending. The harness, its MCP servers and your terminal tabs don't count, because they are busy without any work going on.

A job you stopped, or that waits for you, is on hold: it is never stalled, news of a standstill waits, and that time counts for nothing, give or take the minute between two looks. A job with one session stopped and another at work is not on hold. The reasons are in one place, `isOnHold` in the same file. A job that waits for a usage limit is on hold too, and this counts for each of its sessions: one in a turn is still watched. While work its agent waits for still runs in the background, the job stands as "In background", with the pause in the line below; a server, or a command older than two minutes, is only named beside "Paused". After the reset the job lets its own work in the background end first, which mostly brings its agent on anyway. The card says so, **Continue now** doesn't wait for it, and from then on that work is watched again, because if it hangs nothing else would ever say so. While its bot is the one that waits, or that you keep from going on, a job that needs that bot is not called idle.

Known limits:

- On Windows, programs of Git Bash itself, among them the `sh` that runs `npm`, leave the process tree. A command that is only waiting for one of those can't be seen into, so it is never called quiet, and after five minutes its last activity is no longer shown. Programs such as `node` or `python` started directly are seen.
- Signs are counted for a session, not for each command. One that hangs beside a busy one is not noticed until the busy one is over.
- A turn or command that goes quiet a second time in the same turn is shown, but not told again.
- With two sessions in one job, a note that waits for a busy bot can get lost or arrive late if you stop or answer the other session just then. The job itself still shows the right state.
- A job with a server running is not called idle, however long the bot leaves it.
- An MCP server that was started through `bash -c` or PowerShell can't be told from a command, so it counts as one.
- A command that hangs while it uses the processor, such as an endless loop, looks alive.
- Whether something is a server or a timer is read from its name. A guess that is wrong only keeps the app quiet.
- A question to you is found by its question mark in what the bot said since you last wrote.

### After a merge

`src/main/bots/local-sync.ts` does this, not the model. It is on for every bot; **After a merge** in its settings turns it off.

- **What it does.** It fetches the target branch from `origin` and fast-forwards the local one. If the folder is on another branch, only the local branch moves and no file changes. It never merges, rebases, stashes, switches or creates a branch, and runs no hook of the repository.
- **What it leaves alone.** Commits of your own on that branch, and changed, untracked or ignored files that the merge would change. Other changes stay as they are and don't stop it. A branch that is checked out in another worktree also stays.
- **When.** Merges close together share one update. If a session is in the middle of something in the project folder itself, it waits for that. What failed is tried again after the next merge, at the next start, or with **Update now** on the card.
- **When the app runs from that folder.** Under `electron-vite dev` the window would load the new source files while the app behind it is still the old one. So the update waits until the app closes. A built app, as with `npm start`, is updated at once and the card says that a restart is needed.
- **How the switch is saved.** Beside the bots in `bots.json`, as `leaveFolder`, because an older version refuses a file with an unknown field in a bot. An older version drops it with its next save, and the update is on again.

Known limits: only the remote called `origin`. The app can't see other programs, or another copy of itself, at work in the folder. Dependencies are not installed. A dev app that is killed rather than closed updates at its next start only if that has no dev server, or when it is next closed.

### When the saved bots are damaged

`src/main/bots/store.ts` keeps `bots.json.last-good.tmp` beside `bots.json`; `last-good.ts` decides what is held back.

- **When the copy is refreshed.** Five minutes after the first save it doesn't have yet, or after a start that read the file, and once more when the app closes. No save waits for it. So while the app runs the copy is at most five minutes behind, for one extra write in that time. A copy with every save would double the writes, and would take over a wrong state just as fast. It holds only what was read from or written to `bots.json` successfully, and when that was. It is written like `bots.json`: to a temporary file first, flushed, renamed, mode 0600.
- **What counts as damaged.** Only a file that is empty or no JSON, and still is when it is read again a moment later.
- **In what order.** The damaged file is copied to `bots.json.damaged-<time>.tmp` first, then `bots.json` is replaced in one step. If either fails, nothing has changed. The app never deletes a damaged file.
- **What is held.** The copy can't say what happened after it, so every open job stands as if you had stopped it, and asks before it merges, also if you had let it through. A job that never began waits for **Try again**. What was still to be sent to a job is not sent; its bot reads it, marked as maybe sent already. The same goes for news and messages that had not reached the bot. A bot isn't woken before you write to it, and its switch to merge by itself is off until you turn it on again. A clean-up under way asks whether to keep or remove what is left, and restore points get their full 30 days again.
- **What goes on.** The usual look after a restart at sessions, Git and GitHub. It can find that a pull request was merged and end that job, which keeps files that Git leaves out.
- **Private like `bots.json`.** The names end in `.tmp` because that is what `private-files.ts` keeps out of Git; the app's file and Git views refuse them too. The app has no backup or deletion of a profile of its own that would have to know them: whoever copies or deletes the profile folder takes all of these files along.

Known limits: a bot or job made after the copy is missing from the list, though its session, folder and branch stay. A `bots.json` that is gone altogether is a new profile, as before.

Owner of every row: the lead. Live provider behaviour is the owner's acceptance test.

## Test seams

- **Service with the real `SessionManager`, `SessionStore` and Git repositories, and a scripted adapter** (B-01, B-04 to B-22, B-24, B-25, B-30, B-32 to B-45, B-49, B-51 to B-53, B-55, with a clock and signs of life the test sets). Catches state, ordering, recovery and cleanup mistakes. Misses real model behaviour. L0, L1, and L3 session completion because it touches the turn path.
- **Dispatch gates** for Claude and Pi (B-03). Denied calls never execute.
- **Gateway** (B-04, B-13, B-22): raw calls with another bot's job, a stale token, or during a check-in.
- **Store** with injected write failures, damaged, newer and locked files with and without a usable copy (B-49, B-50), and v0.4 data.
- **Leftovers** against a repository holding each kind of worktree (B-23).
- **Process tracker** with made-up samples (B-34, B-35): what counts as a sign of life. The same for what Stop may end (B-52), for Windows and POSIX, and once with real processes on the system the tests run on. Cleaning up (B-53) runs once on Windows with real programs, a real terminal tab and real worktrees.
- **Renderer** component tests, and one Electron suite that drives the real app and real Claude Code with a scripted model server (B-01 to B-03, B-05, B-07, B-11, B-12, B-14, B-15, B-21, B-23, B-25 to B-31, B-33, B-37, B-40 to B-42, B-46, B-47, B-49, B-51, B-52, B-55). L2. The same suite runs its first journey, B-37 and B-52 on an installed Pi. It is what catches a harness that behaves differently from the scripted adapter: Claude Code offering its own `/goal`, keeping the prompt a session began with, hiding MCP tools behind a search, and looking idle until a turn that started by itself says its first word; Pi saying nothing about a turn it was stopped in.

## Prior art

Routine delivery for guarded host-authored turns; the merge gateway for per-session tools; merge cards; Housekeep's checked worktree removal; the v0.4 profile store and its private-file guard.

## Slices

Built in order on one branch, because the owner wants to test the whole. Each is its own commit.

| ID | Slice | Depends on | Owns |
| --- | --- | --- | --- |
| S1 | Retire the v0.4 managed runtime; keep the profile file guard | — | `src/main/bots/`, managed-session code and its tests |
| S2 | Bot records, tagged sessions, chat gate and tools | S1 | `src/shared/bots.ts`, `src/main/bots/`, `resources/mcp/vocs-bots.mjs`, session and harness seams |
| S3 | Jobs, wakes, follow-ups, merging | S2 | `src/main/bots/` |
| S4 | Cleanup, restore points, leftovers | S3 | `src/main/bots/` |
| S5 | Bots tab, chat, jobs, memory, suggestions, leftovers | S2–S4 | `src/renderer/src/components/bots/`, sidebar, panel, transcript |
| S6 | Integrated Electron acceptance and docs | S5 | `tests/e2e.bots.test.ts`, docs |

- [x] S1
- [x] S2
- [x] S3
- [x] S4
- [x] S5
- [x] S6

Live provider behaviour is not covered: how well a real model writes briefs, judges results and stays quiet is the owner's acceptance test.

## Out of scope

Other harnesses, bots talking to each other, webhooks and app connectors, running while Vocs Code is closed, phone or relay access, deleting remote branches, and moving bot jobs onto the Vocs Engine.

## Open

None.
