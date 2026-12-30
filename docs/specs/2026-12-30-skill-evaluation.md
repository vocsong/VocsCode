# Skill evaluation

Status: approved scope, later stage · 30 December 2026 · part of [Native background review](2026-12-30-native-review.md) · slices S24, S25

Change a skill because it measurably helps, not because it reads better.

**A good skill** is short and says its purpose, principles, acceptance criteria and when a person has to decide. What a tool can check goes into a tool. Bundled skills and a project's own, for example in `.agents/skills/`, are treated alike and stay where they are. One attempt uses one fixed revision, and it is recorded. A new attempt reads the currently approved one, so an old conversation can't bring back old rules.

## S24 · Compare two versions

**From a real failure to a task.** Say builders check the saved state after a restart and miss the interrupted badge. Keep a cleaned fixture with a starting state, a task in a user's words and a hidden check for worker **and** badge. Add a near case where the badge has to stay, and an unrelated one that shows needless work. Propose the smallest edit. If an ordinary test can catch it, write that too. Private transcripts, names and credentials never go into shared fixtures.

**The comparison:**

1. Fix tasks, scoring, limits and the decision rule before the first run. Keep some tasks unseen while the edit is written.
2. Run both versions in clean, separate copies with the same commit, tools, rights, harness, model and effort, taken from the bot. Record anything the provider changed meanwhile.
3. Mix the order. Hide version, author, times and other hints from the judge where possible. Hard checks first, judgement only for what they can't tell.
4. Repeat noisy tasks within the budget. Timeouts, retries and failures count for the version they happened in. Measure success, missed defects, wrong blocks, questions to the owner, time, tokens and runner time.
5. A person looks at a blinded sample and at disagreements. A judge of the same model family shares its blind spots; say so, and follow a stricter rule where there is one. See [evaluation practice](https://developers.openai.com/api/docs/guides/evaluation-best-practices).

**Cost.** Every run is a paid model run: tasks × versions × repeats, plus judging. The app shows that number and asks before each evaluation. Offline tests of the evaluator use scripted models.

## S25 · Decide, publish, go back

- Show wins, losses and ties per kind of task, with uncertainty and cost. Which losses rule out an edit is fixed beforehand. **Losing a required permission check is never made up for** by gains elsewhere.
- Weak evidence: keep the current version. A rule is removed only by the same process. No measured gain in a small sample doesn't mean that a rare safety rule can go.
- A small set for each edit, a larger one before a skill goes to other projects.
- Publishing goes through the existing way for skills and **needs the owner's approval each time**. For bundled playbooks that is the `vstack` repository.
- Keep both versions, the results, the approval and how to go back. Go back on a confirmed regression and add the missed case to the set.
- A failure leads to a proposal. Nothing rewrites active rules by itself.

## Acceptance

| ID | Try | Expected | Slice |
| --- | --- | --- | --- |
| N23 | Two identical versions | No winner; the result says how sure it is | S24 |
| N24 | Change task, model or scoring after the start | The comparison is invalid | S24 |
| Q12 | An edit helps common cases and loses a required approval check | Not published. The current skill stays | S25 |
| N25 | Publish, then report a regression | The earlier revision is back for new attempts; running ones keep theirs | S25 |
