/** One resolver for every session of a job, and what may be said about independence (N15, R03, R05). */
import { describe, expect, it } from 'vitest';
import { independence, modelFamily, resolveRoleSession } from '../src/main/review/roles';
import { botEffort, type Bot, type BotJob } from '../src/shared/bots';
import type { AppSettings, EffortLevel, ModelRef } from '../src/shared/types';

const chosen: ModelRef = { provider: 'anthropic', model: 'chosen-for-the-chat' };
const defaults = { claude: { provider: 'anthropic', model: 'claude-default' }, pi: { provider: 'openai', model: 'pi-default' } };

/** `BotJobs.config` as it was before the resolver, at f693ca97. */
function before(bot: Bot, job: BotJob, settings: AppSettings) {
  const effort = job.effort ?? botEffort(bot, settings.defaultEffort);
  const harness = job.jobHarness ?? bot.harness;
  const model = job.jobHarness ? settings.defaultModelByHarness[harness] : bot.model;
  return { harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

describe('N15: the builder runs on what it ran on before', () => {
  const harnesses = ['claude', 'pi', 'antigravity'] as const;
  const levels: (EffortLevel | undefined)[] = [undefined, 'low', 'high'];
  it('for every combination of job, bot and app settings', () => {
    let combinations = 0;
    for (const harness of harnesses) for (const jobHarness of [undefined, ...harnesses]) for (const model of [undefined, chosen]) for (const own of levels) for (const asked of levels) for (const app of levels) for (const known of [{}, defaults]) for (const call of levels) {
      const bot = { harness, ...(model ? { model } : {}), ...(own ? { effort: own } : {}) } as Bot;
      const job = { ...(jobHarness ? { jobHarness } : {}), ...(asked ? { effort: asked } : {}) } as BotJob;
      const settings = { ...(app ? { defaultEffort: app } : {}), defaultModelByHarness: known } as AppSettings;
      const { source, ...now } = resolveRoleSession('builder', job, bot, settings, call ? { effort: call } : {});
      expect(now).toEqual(before(bot, call ? { ...job, effort: call } : job, settings));
      // The role changes nothing yet.
      expect(resolveRoleSession('standards', job, bot, settings, call ? { effort: call } : {})).toEqual({ ...now, source });
      combinations++;
    }
    expect(combinations).toBe(3 * 4 * 2 * 3 * 3 * 3 * 2 * 3);
  });

  it('R03: never passes the chat’s model to another harness', () => {
    const settings = { defaultModelByHarness: defaults } as unknown as AppSettings;
    expect(resolveRoleSession('standards', { jobHarness: 'claude' }, { harness: 'pi', model: chosen }, settings)).toEqual({ harness: 'claude', model: defaults.claude, source: { harness: 'job', model: 'app', effort: 'none' } });
  });

  it('R05: leaves the effort out where nobody set one, and says so', () => {
    const settings = { defaultModelByHarness: {} } as AppSettings;
    const found = resolveRoleSession('standards', {}, { harness: 'claude' }, settings);
    expect(found).not.toHaveProperty('effort');
    expect(found.source).toEqual({ harness: 'bot', model: 'none', effort: 'none' });
  });
});

describe('model families', () => {
  it.each([['claude-opus-5-6', 'claude'], ['us.anthropic.claude-sonnet-5-6-v1', 'claude'], ['gpt-6.2-sol', 'gpt'], ['openai/o4-mini', 'gpt'], ['gemini-4-neon', 'gemini'], ['glm-6', 'glm'], ['scripted', 'unknown'], [undefined, 'unknown']] as const)('%s is %s', (model, family) => {
    expect(modelFamily(model)).toBe(family);
  });
  it('never calls an unknown family the same or a different one', () => {
    expect(independence('claude-opus-5-6', 'claude-haiku-5-5')).toBe('same');
    expect(independence('gpt-6.2', 'claude-opus-5-6')).toBe('different');
    expect(independence('scripted', 'scripted')).toBe('unknown');
    expect(independence('claude-opus-5-6', undefined)).toBe('unknown');
  });
});
