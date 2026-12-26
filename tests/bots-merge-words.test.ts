/** The two things the app reads in what you type to a bot (B-13): a message that is only a merge command, and a no to merging. */
import { describe, expect, it } from 'vitest';
import { mentionsMerge, mergeCommand, refusedJobs, refusesMerge } from '../src/main/bots/merge-words';
import type { BotJob } from '../src/shared/bots';

const pr = (number: number): BotJob['pr'] => ({ url: `https://github.com/o/r/pull/${number}`, number, state: 'open', head: 'a', base: 'main', checks: 'passed', merge: 'ready' });
const flicker = { id: 'job_aaaaaa', title: 'Stop the flicker', pr: pr(12) };
const dark = { id: 'job_bbbbbb', title: 'Follow dark mode', pr: pr(13) };

describe('a message that is only a merge command', () => {
  it.each([
    'merge it', 'Merge it!', 'merge', 'Yes, merge it', 'yes merge it, thanks', 'OK, merge it now please', 'Looks good, ship it', 'Looks good to me! Merge it.', 'LGTM ship it', 'Great work. Merge it.',
    'I’m happy with it, merge it', 'You can go ahead and merge it once the checks pass, thanks', 'Please merge it when the tests are green.', 'merge when green', 'merge it when you’re done', 'Approved, merge it',
    'Awesome, merge it and clean up', 'feel free to merge when ready', 'just merge it already', 'merge pls', 'Merge the PR', 'merge 12', 'Merge PR #12 please', 'merge pull request 12 when it passes',
    'Merge stop the flicker', 'ok, merge “Stop the flicker” once it’s green', 'Merge it\nthanks'
  ])('“%s”', (text) => expect(mergeCommand(text, flicker)).toBe('one'));

  it.each(['Merge both', 'merge them when they pass', 'Yes, merge all of them', 'ship them', 'merge everything'])('“%s” is about every job', (text) => expect(mergeCommand(text, flicker)).toBe('all'));

  it('counts “all the checks” as checks, not as every job', () => expect(mergeCommand('merge it once all the checks pass', flicker)).toBe('one'));

  it.each([
    // Part of something longer, so it may be about something else.
    'Fix the flicker and merge it once it’s green.', 'PR #999 looks good, merge it.', 'PR #999 looks good. Merge it.', 'Change the button label to: Merge it.', 'The docs one is fine. Merge it.', 'Mika said: merge it', '> merge it',
    // Another job or another pull request.
    'Merge PR #999 please', 'Merge 999', 'Merge follow dark mode', 'merge the docs PR', 'Merge these two JSON files', 'Merge all the duplicate helpers',
    // A condition, another time, someone else or another branch.
    'Merge it if Mika agrees', 'Merge it once Mika approved', 'As soon as Mika is back, merge it', 'I’ll try it first, then merge it', 'Merge it if it passes the Windows smoke test', 'Merge it tomorrow', 'Tomorrow, merge it',
    'I’ll merge it', 'Mika can merge it', 'Merge it into staging', 'Rebase, merge main into it and push', 'merge it when I’m back',
    // Not a command at all.
    'merge it?', 'Can you merge it?', 'Should we merge it', 'Did you merge it', 'Don’t merge it', 'No, merge it', 'Fix the merge conflict', 'How does merge work here', 'yes', 'ok go ahead', ''
  ])('“%s” is not one', (text) => expect(mergeCommand(text, flicker)).toBeUndefined());

  it('stays quick on a message made to be slow', () => {
    const start = performance.now();
    for (const text of ['looks good to me '.repeat(3000), 'thanks, '.repeat(3000), `merge it${' now'.repeat(3000)}x`]) expect(mergeCommand(`${text}?`, flicker)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('a no to merging', () => {
  it.each([
    'Don’t merge it yet', 'Actually, dont merge', 'Never merge without asking me', 'Hold the merge.', 'Pause the merge please', 'Wait with the merge.', 'Push it without merging', 'You can’t merge it yet', 'It isn’t ready, so no merging',
    'Fix it, but don’t merge it.', 'Looks good. Do not merge anything else.', 'Fix the flicker.\nDon’t ship it yet.'
  ])('“%s”', (text) => {
    expect(refusesMerge(text)).toBe(true);
    expect(refusedJobs(text, [flicker, dark])).toEqual([flicker, dark]);
  });

  it('is about the jobs it names', () => {
    expect(refusedJobs('Don’t merge stop the flicker.', [flicker, dark])).toEqual([flicker]);
    expect(refusedJobs('Don’t merge #13 yet', [flicker, dark])).toEqual([dark]);
    // “Stop” is only part of the name here.
    expect(refusedJobs('Merge stop the flicker. Don’t merge follow dark mode.', [flicker, dark])).toEqual([dark]);
    // A one-word title can turn up in any sentence.
    expect(refusedJobs('Don’t merge before the tests pass', [flicker, { ...dark, title: 'Tests' }])).toHaveLength(2);
  });

  it.each(['Merge it', 'Don’t touch the CSS.', 'What does it do now?', 'Fix the merge conflict', 'No rush.', ''])('“%s” is none', (text) => {
    expect(refusesMerge(text)).toBe(false);
    expect(refusedJobs(text, [flicker])).toEqual([]);
  });

  it('knows when merging comes up at all', () => expect(['Fix it and merge it', 'Then ship it', 'Fix the emergency exit'].map(mentionsMerge)).toEqual([true, true, false]));
});
