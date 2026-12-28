/** Reading a usage limit from what a harness said, and nothing from what it said about anything else. */
import { describe, expect, it } from 'vitest';
import { clockTime, readUsageLimit, usageLimitOf } from '../src/shared/usage-limit';

const utc = (text: string) => Date.parse(`${text}Z`);
/** 10:05 PM on 27 December in Singapore. */
const at = utc('2026-12-27T14:05:00');

describe('readUsageLimit', () => {
  it.each([
    ['a 5-hour limit after midnight there', 'success: You\'ve hit your 5-hour limit · resets 1:50am (Asia/Singapore) · out of usage credits', at, { window: 'session', resetsAt: utc('2026-12-27T17:50:00') }],
    ['a session limit, with a curly quote', 'You’ve hit your session limit · resets 11pm (Asia/Singapore)', at, { window: 'session', resetsAt: utc('2026-12-27T15:00:00') }],
    ['a zone behind the PC, on the day before', 'You\'ve hit your limit · resets 11:30am (America/New_York)', at, { resetsAt: utc('2026-12-27T16:30:00') }],
    ['a weekly limit with its date', 'You\'ve hit your weekly limit · resets Dec 31, 3pm (Asia/Singapore)', at, { window: 'weekly', resetsAt: utc('2026-12-31T07:00:00') }],
    ['a weekly limit in the next year', 'You\'ve hit your weekly limit · resets Jan 2, 2027, 9:30am (Asia/Singapore)', at, { window: 'weekly', resetsAt: utc('2027-01-02T01:30:00') }],
    ['one model only', 'You\'ve hit your Opus limit · resets Dec 30, 8am (UTC)', at, { window: 'weekly', model: 'opus', resetsAt: utc('2026-12-30T08:00:00') }],
    ['a spend limit with the plan’s own reset', 'You\'ve hit your monthly spend limit · your session limit resets 11pm (Asia/Singapore)', at, { resetsAt: utc('2026-12-27T15:00:00') }],
    ['noon and midnight', 'You\'ve hit your limit · resets 12am (UTC)', at, { resetsAt: utc('2026-12-28T00:00:00') }],
    ['a moment that has just passed, not the same time tomorrow', 'You\'ve hit your session limit · resets 10:04pm (Asia/Singapore)', at, { window: 'session', resetsAt: utc('2026-12-27T14:04:00') }],
    ['the hour that comes twice when clocks go back: the later one', 'You\'ve hit your limit · resets 1:30am (America/New_York)', utc('2026-11-01T04:00:00'), { resetsAt: utc('2026-11-01T06:30:00') }],
    ['a time in summer time', 'You\'ve hit your limit · resets 9am (Europe/London)', utc('2026-07-01T05:00:00'), { resetsAt: utc('2026-07-01T08:00:00') }],
    ['Pi on a ChatGPT plan', 'You have hit your ChatGPT usage limit (plus plan). Try again in ~95 min.', at, { resetsAt: at + 95 * 60_000 }],
    ['an older Claude message with a timestamp', `Claude AI usage limit reached|${(at + 3_600_000) / 1000}`, at, { resetsAt: at + 3_600_000 }]
  ])('reads %s', (_what, text, when, limit) => {
    expect(readUsageLimit(text, when)).toEqual(limit);
  });

  it.each([
    ['no time at all', 'You\'ve hit your limit', {}],
    ['a time without its zone', 'You\'ve hit your session limit · resets 1:50am', { window: 'session' }],
    ['a zone that does not exist', 'You\'ve hit your limit · resets 1:50am (Mars/Olympus)', {}],
    ['a time that does not exist', 'You\'ve hit your limit · resets 27:80pm (UTC)', {}],
    ['a session limit that would last longer than a session', 'You\'ve hit your session limit · resets 9am (Asia/Singapore)', { window: 'session' }],
    ['a date long gone', 'You\'ve hit your weekly limit · resets Mar 3, 9am (UTC)', { window: 'weekly' }],
    ['a Codex message', 'Codex error: The usage limit has been reached', {}],
    ['credits that ran out, which may need the user', 'You\'re out of usage credits. /model to switch models.', { credits: true }],
    ['a monthly spend limit, which the user can raise', 'You\'ve hit your monthly spend limit · raise it at claude.ai/settings/usage', { credits: true }],
    ['the spend limit of an organisation', 'You\'ve hit your org\'s monthly spend limit · ask your admin to raise it at claude.ai/admin-settings/usage', { credits: true }],
    ['a shared budget', 'You\'ve hit your team\'s shared budget. /model to switch models.', { credits: true }],
    ['an organisation without funds', 'Your org is out of usage · contact your admin', { credits: true }],
    ['a limit on Fable alone', 'You\'ve reached your Fable limit. Run /usage-credits to continue or switch models with /model.', { window: 'weekly', model: 'fable' }]
  ])('leaves the time unknown for %s', (_what, text, limit) => {
    expect(readUsageLimit(text, at)).toEqual(limit);
  });

  it.each([
    'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    'API Error: Server is temporarily limiting requests (not your usage limit)',
    '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit."}}',
    'Invalid API key · Please run /login', 'Your credit balance is too low to access the Anthropic API.', 'You\'ve hit your fast limit · resets in 12m',
    'prompt is too long: 210000 tokens > 200000 maximum', 'Claude Code process exited with code 1', '', undefined
  ])('is not a usage limit: %s', (text) => {
    expect(readUsageLimit(text, at)).toBeUndefined();
  });
});

describe('usageLimitOf', () => {
  it('believes what the harness reported over what it wrote, and only for a turn that failed', () => {
    const error = 'You\'ve hit your limit · resets 11pm (Asia/Singapore)';
    expect(usageLimitOf({ ts: at, status: 'failed', error, limit: { resetsAt: 5 } })).toEqual({ resetsAt: 5 });
    expect(usageLimitOf({ ts: at, status: 'failed', error })).toEqual({ resetsAt: utc('2026-12-27T15:00:00') });
    expect(usageLimitOf({ ts: at, status: 'completed', error })).toBeUndefined();
    expect(usageLimitOf({ ts: at, status: 'interrupted', error })).toBeUndefined();
  });
});

describe('clockTime', () => {
  const now = new Date(2026, 11, 27, 22, 0).getTime();
  it('says the time alone when that is clear, and the day when it is not', () => {
    const tonight = new Date(2026, 11, 28, 1, 50).getTime();
    const time = new Date(tonight).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    expect(clockTime(tonight, now)).toBe(time);
    expect(clockTime(new Date(2026, 11, 30, 1, 50).getTime(), now)).toBe(`${new Date(2026, 11, 30).toLocaleDateString([], { weekday: 'short' })}, ${time}`);
    expect(clockTime(new Date(2027, 0, 8, 1, 50).getTime(), now)).toBe(`${new Date(2027, 0, 8).toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`);
  });
});
