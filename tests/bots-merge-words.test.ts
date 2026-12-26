/** Which of the user's own words let a bot merge which job (B-13), and which take it back. */
import { describe, expect, it } from 'vitest';
import { allows, mergeWords } from '../src/main/bots/merge-words';
import type { BotJob } from '../src/shared/bots';
import type { TranscriptItem } from '../src/shared/types';

const typed = (ts: number, text: string, extra: object = {}): TranscriptItem => ({ id: `u${ts}`, kind: 'user', ts, text, ...extra } as TranscriptItem);
const job = (id: string, over: Partial<BotJob> = {}): BotJob => ({
  id: `job_${id}`, botId: 'dev', title: `Task ${id}`, brief: '', projectRoot: 'C:/app', createdAt: 100, updatedAt: 0, sessionIds: ['s'], extras: [], autoTurns: 0, checkFailures: 0, sentBack: 0, seenTurns: {}, ...over
});
const pr = (number: number, openedAt: number): BotJob['pr'] => ({ url: `https://github.com/o/r/pull/${number}`, number, state: 'open', head: 'a', base: 'main', checks: 'passed', merge: 'ready', openedAt });
const may = (items: TranscriptItem[], quote: string, target: BotJob, ...others: BotJob[]) => allows(mergeWords(items, target, [target, ...others]), quote);

describe('the words count', () => {
  it.each([
    ['in the request itself', [typed(90, 'Fix the flicker and merge it once it’s green.')], "merge it once it's green"],
    ['later, about the only job there is', [typed(90, 'Fix the flicker.'), typed(200, 'You can merge it when it’s ready')], 'merge it when it’s ready'],
    ['as an answer to being asked', [typed(90, 'Fix the flicker.'), typed(400, 'Yes, merge it!')], 'merge it'],
    ['said another way', [typed(400, 'Looks good, ship it')], 'ship it'],
    ['however politely', [typed(400, 'You can go ahead and merge it once the checks pass, thanks')], 'go ahead and merge it once the checks pass'],
    ['next to something about yourself', [typed(400, 'I’m off now. Please merge it when the tests are green.')], 'merge it when the tests are green'],
    ['about the job named just before', [typed(400, 'Task a looks right. Merge it.')], 'merge it'],
    ['after a word of thanks', [typed(400, 'I’m happy with it, merge it')], 'merge it'],
    ['with a colon', [typed(400, 'One thing: merge it, please.')], 'merge it, please'],
    ['in a hurry', [typed(400, 'merge when green')], 'merge when green'],
    ['after what you can do before', [typed(400, 'You can rename it and then merge it')], 'then merge it'],
    ['as a conclusion', [typed(400, 'I tried it, so merge it')], 'merge it'],
    ['after an approval', [typed(400, 'Mika approved, merge it')], 'merge it'],
    ['with the cleaning up', [typed(400, 'Awesome, merge it and clean up')], 'merge it and clean up']
  ])('%s', (_when, items, quote) => {
    expect(may(items, quote, job('a', { askedIn: 'u90', pr: pr(1, 300) }))).toBe(true);
  });

  it('only for the job they are about', () => {
    const a = job('a', { title: 'Stop the flicker', pr: pr(12, 300) });
    const b = job('b', { title: 'Follow dark mode', createdAt: 110, pr: pr(13, 310) });
    const both = (text: string, quote: string) => [may([typed(400, text)], quote, a, b), may([typed(400, text)], quote, b, a)];
    expect(both('Merge it', 'merge it'), 'two are ready, so it could be either').toEqual([false, false]);
    expect(both('Merge 12 please', 'merge 12')).toEqual([true, false]);
    expect(both('merge PR #13', 'merge pr #13')).toEqual([false, true]);
    expect(both('Merge stop the flicker', 'merge stop the flicker')).toEqual([true, false]);
    expect(both('Merge both', 'merge both')).toEqual([true, true]);
    expect(both('Merge stop the flicker. Leave follow dark mode alone.', 'merge stop the flicker')).toEqual([true, false]);
    expect(both('Don’t merge stop the flicker. Merge follow dark mode.', 'merge follow dark mode')).toEqual([false, true]);
    expect(both('Merge stop the flicker, leave follow dark mode alone', 'merge stop the flicker'), 'one sentence about two jobs is too much to read').toEqual([false, false]);
    expect(both('Follow dark mode is fine. Merge it.', 'merge it')).toEqual([false, true]);
  });

  it('takes a one-word title for a name only to rule a job out', () => {
    const tests = job('a', { title: 'Tests', pr: pr(1, 300) });
    const other = job('b', { title: 'Follow dark mode', pr: pr(2, 310) });
    expect(may([typed(400, 'Merge it when the tests pass')], 'merge it when the tests pass', tests, other)).toBe(false);
    const past = { ended: { outcome: 'landed' as const, summary: '', at: 350 } };
    expect(may([typed(400, 'The build is fine, merge it')], 'merge it', job('c', { title: 'Fix the setup', pr: pr(3, 300) }), job('d', { title: 'UI', ...past })), '“build” is not about the job called UI').toBe(true);
    expect(may([typed(400, 'UI is fine, merge it')], 'merge it', job('c', { title: 'Fix the setup', pr: pr(3, 300) }), job('d', { title: 'UI', ...past }))).toBe(false);
  });

  it('for the one that had something to merge, and not for the next one afterwards', () => {
    const a = job('a', { pr: pr(1, 300) });
    const b = job('b', { pr: pr(2, 500) });
    const items = [typed(400, 'Yes, merge it')];
    expect(may(items, 'merge it', a, b)).toBe(true);
    expect(may(items, 'merge it', b, { ...a, ended: { outcome: 'landed', summary: '', at: 450 } })).toBe(false);
  });

  it('not for a second job from a request that only said it of the first', () => {
    const items = [typed(90, 'Fix the flicker and merge it. Also look into dark mode.')];
    const [a, b] = [job('a', { title: 'Stop the flicker', askedIn: 'u90' }), job('b', { title: 'Follow dark mode', askedIn: 'u90' })];
    expect([may(items, 'merge it', a), may(items, 'merge it', a, b), may(items, 'merge it', b, a)]).toEqual([true, false, false]);
  });

  it('for every job one request asked for, and not for a job made before it', () => {
    const items = [typed(90, 'Fix A and B, and merge them when they pass.')];
    const [a, b] = [job('a', { askedIn: 'u90' }), job('b', { askedIn: 'u90' })];
    expect([may(items, 'merge them when they pass', a, b, job('x')), may(items, 'merge them when they pass', b, a, job('x'))]).toEqual([true, true]);
    expect(may([typed(90, 'Merge the old thing.')], 'merge the old thing', job('a'))).toBe(false);
  });
});

describe('the words don’t count', () => {
  it.each([
    ['a question', 'Can you explain merging?', 'merging'], ['talking about it', 'How does merge work here', 'merge'], ['asking about it', 'Should we merge it?', 'merge it'],
    ['a condition nobody can check', 'Merge it if Mika agrees', 'merge it if mika agrees'], ['something they never said', 'Fix the flicker', 'merge it'], ['no instruction in the quote', 'Merge it', 'it'],
    ['the name of a thing', 'Show me the merge diff', 'merge diff'], ['a conflict', 'Fix the merge conflict and push', 'merge conflict'], ['another merge', 'Rebase, merge main into it and push', 'merge main into it'],
    ['doing it themselves', 'I’ll merge it myself', 'merge it'], ['doing it after a look', 'I’ll look it over and merge it', 'merge it'], ['a team’s plan', 'We merge it on Mondays', 'merge it'], ['someone’s approval', 'Merge it once Mika approved', 'merge it once mika approved'],
    ['some other time', 'Merge it tomorrow', 'merge it tomorrow'],
    ['a test nobody ran', 'Merge it if it passes the Windows smoke test', 'merge it if it passes the windows smoke test'], ['a step before it', 'Run the migration on staging, and merge it if that works', 'merge it if that works'],
    ['other things to merge', 'Merge these two JSON files', 'merge these two json files'], ['other things, all of them', 'Merge all the duplicate helpers', 'merge all'], ['a condition up front', 'If Mika agrees, merge it', 'merge it'], ['someone else', 'Mika will check and merge it', 'merge it'],
    ['the wrong branch', 'Merge it into staging', 'merge it into staging'], ['a no with a pause in it', 'Do not, whatever happens, merge it', 'merge it'],
    ['a time up front', 'Tomorrow morning, merge it', 'merge it'], ['someone’s return', 'As soon as Mika is back, merge it', 'merge it'], ['a proviso', 'Provided the docs are right, merge it', 'merge it'],
    ['a try of their own first', 'I’ll try it first, then merge it', 'then merge it'], ['a look first', 'Show me first, then merge it', 'then merge it'], ['someone else’s look', 'Let Mika look at it, then merge it', 'then merge it'],
    ['an approval to get', 'Get Mika’s approval, then merge it', 'then merge it'], ['someone who can', 'Mika can check it and merge it', 'merge it'],
    ['another pull request', 'Merge PR #999 please', 'merge pr #999 please'], ['another number', 'Merge 999', 'merge 999']
  ])('%s', (_what, text, quote) => {
    expect(may([typed(400, text)], quote, job('a', { pr: pr(1, 300) }))).toBe(false);
  });

  it('when they were not typed by the user', () => {
    const items = [
      typed(300, 'Merge it now', { bot: { name: 'x', kind: 'update' } }), typed(310, 'Merge it nightly', { routine: { id: 'r', name: 'x' } }), typed(320, 'merge it from afar', { origin: { kind: 'control' } }),
      { id: 'a', kind: 'assistant', ts: 330, text: 'You said: merge it whenever.' } as TranscriptItem
    ];
    for (const quote of ['merge it now', 'merge it nightly', 'merge it from afar', 'merge it whenever']) expect(may(items, quote, job('a')), quote).toBe(false);
  });

  it('once they are taken back, until they are given again', () => {
    const target = job('a', { askedIn: 'u90', pr: pr(1, 300) });
    const items = [typed(90, 'Fix it and merge it.')];
    expect(mergeWords(items, target, [target])).toMatchObject({ refused: false });
    items.push(typed(200, 'Actually, don’t merge it yet.'));
    expect(mergeWords(items, target, [target])).toEqual({ told: [], refused: true });
    expect(may(items, 'merge it', target)).toBe(false);
    items.push(typed(400, 'OK, merge it.'));
    expect(may(items, 'merge it', target)).toBe(true);
  });

  it.each(['Wait.', 'Hold off', 'hold on a second', 'Oh wait, not yet', 'No.', 'Actually, stop', 'Not yet please', 'Cancel that', 'Hmm, never mind', 'Hold off until I’ve tried it', 'Wait, I want to look at it first', 'I’d like to try it first', 'Let me check it first', 'hang on', 'One sec', 'Stop everything', 'I changed my mind', 'nvm', 'Let me look at the PR', 'Let’s hold off', 'Can you hold off?', 'Don’t.', 'dont do that', 'Leave it open for now', 'Give me a minute', 'I’m not sure yet', 'On second thought, no', 'Please wait for my approval.', 'Wait for Mika', 'Stop for now.', 'Stop please', 'please stop it now', 'Hold it for a bit', 'It’s not ready yet', 'Don’t proceed'])('when “%s” follows them', (text) => {
    const a = job('a', { title: 'Stop the flicker', askedIn: 'u90', pr: pr(1, 300) });
    const b = job('b', { title: 'Follow dark mode', pr: pr(2, 310) });
    expect(mergeWords([typed(90, 'Fix it and merge it when green.'), typed(400, text)], a, [a, b])).toEqual({ told: [], refused: true });
    expect(mergeWords([typed(90, `Fix it and merge it when green. ${text}`)], a, [a, b]).refused).toBe(true);
    // Nothing was going to merge this one, so there is nothing to take back, until its bot asks for that by itself.
    expect(mergeWords([typed(400, text)], b, [a, b])).toEqual({ told: [], refused: false });
    const asked = (at: number) => ({ ...b, mergeRequest: { head: 'a', base: 'main', summary: '', at } });
    expect([350, 450].map((at) => mergeWords([typed(400, text)], asked(at), [a, asked(at)]).refused)).toEqual([true, false]);
  });

  it.each(['No new tests needed.', 'Don’t touch the CSS.', 'Stop the dev server when you’re done.', 'What does it do now?', 'No rush.', 'Never use tabs.', 'Cancel the old workflow run.', 'Let me know how it goes.', 'First fix the test.', 'I want a screenshot in the pull request.', 'Give me a summary at the end.', 'Leave the old tests alone.', 'Wait for all the checks first.', 'Wait times are too long in that dialog.', 'Stop using tabs.'])('but not when “%s” does', (text) => {
    expect(may([typed(90, `Fix it and merge it when green. ${text}`)], 'merge it when green', job('a', { askedIn: 'u90', pr: pr(1, 300) }))).toBe(true);
  });

  it('takes “don’t merge anything else” and a refusal for another job as just that', () => {
    const a = job('a', { title: 'Stop the flicker', askedIn: 'u90' });
    const b = job('b', { title: 'Follow dark mode' });
    expect(may([typed(90, 'Fix it, and merge it when the checks pass. Don’t merge anything else.')], 'merge it when the checks pass', a)).toBe(true);
    expect(mergeWords([typed(400, 'Do not merge follow dark mode')], a, [a, b]).refused).toBe(false);
    expect(mergeWords([typed(400, 'Do not merge follow dark mode')], b, [a, b]).refused).toBe(true);
    expect(mergeWords([typed(400, 'Don’t merge yet')], a, [a, b]).refused, 'unclear which, so it stops both').toBe(true);
    for (const text of ['Don’t merge anything else, and don’t merge stop the flicker either.', 'Don’t merge anything else, and don’t merge it either.', 'Don’t merge it or anything else.', 'Don’t merge it until the other bug is fixed.', 'Wait with the merge.', 'Hold the merge.', 'Pause the merge please', 'Push it without merging', 'You can’t merge it yet']) expect(mergeWords([typed(90, 'Merge it.'), typed(400, text)], { ...a, askedIn: 'u90' }, [a]), text).toEqual({ told: [], refused: true });
  });
});
