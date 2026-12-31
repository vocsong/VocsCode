/** Instructions delivered at harness start, not a prediction of the model’s next tool call. */
import { afterEach, expect, it, vi } from 'vitest';
import { closeWorlds, makeWorld, withJob } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
afterEach(closeWorlds);

it.each([
  ['pi', 'ask_user', 'AskUserQuestion'],
  ['claude', 'AskUserQuestion', 'ask_user']
] as const)('%s requires its own question tool for missing input, including questions from jobs', async (harness, tool, other) => {
  const world = await makeWorld();
  const { job } = await withJob(world, 'Change visibility', { harness });
  const chat = world.chatStarts[0];
  expect(chat).toContain(`In a turn the user wrote, call ${tool} if your next step depends on the answer`);
  expect(chat).not.toContain('prefer the question picker');
  expect(chat).toContain('for anything that can wait, call ask_decision');
  expect(chat).not.toContain(other);
  expect(chat).toContain('One question per card');
  expect(chat).toContain('wait for the answer');
  expect(chat).toContain('Dismissed or skipped is not consent');
  expect(chat).toContain('question from a job');
  expect(chat).toContain('review all your open jobs');
  expect(chat).toContain('request_merge only for a verified PR');
  const instructions = world.service.instructions(world.sessionOf(job));
  expect(instructions).toContain('end your turn with the question');
  expect(instructions).not.toContain(tool);
});

it.each([
  ['antigravity', 'pi'], ['antigravity', 'claude'],
  ['pi', 'antigravity'], ['claude', 'antigravity'],
  ['pi', 'claude'], ['claude', 'pi']
] as const)('%s chat keeps its question rules when jobs use %s', async (harness, jobHarness) => {
  const world = await makeWorld();
  const { job } = await withJob(world, 'Change visibility', { harness, jobHarness });
  const chat = world.chatStarts[0];
  expect(world.sessionOf(job).config.harness).toBe(jobHarness);
  expect(chat).toContain(`configured default model for ${jobHarness}`);
  expect(chat).toContain('Resolve coordination questions yourself within scope');
  expect(chat).toContain('never guess or override the scheduler');
  if (harness === 'antigravity') {
    expect(chat).toContain('native ask_question tool with one question per card');
    expect(chat).toContain('Only if ask_question is unavailable, ask one plain question in text');
    expect(chat).toContain('A skipped or cancelled card is not an answer');
    expect(chat).toContain('only delivers direct user turns');
    expect(chat).toContain('never substitute commands');
    expect(chat).not.toMatch(/ask_user|AskUserQuestion|show the question card/);
  } else {
    expect(chat).toContain(`call ${harness === 'pi' ? 'ask_user' : 'AskUserQuestion'} if`);
    expect(chat).not.toContain(harness === 'pi' ? 'AskUserQuestion' : 'ask_user');
    expect(chat).not.toContain('ask_question');
    expect(chat).toContain('call ask_decision');
  }
  expect(chat).not.toContain('Ask questions in text');
  expect(chat).toContain('An answer is never a merge approval');
  expect(world.service.instructions(world.sessionOf(job))).not.toMatch(/ask_user|AskUserQuestion|ask_question/);
});

it('instructs the bot to distinguish status from blockers and keep permissions out of Q&A', async () => {
  const world = await makeWorld();
  const bot = await world.service.create(world.profile());
  await world.manager.send(bot.chatSessionId!, { text: 'Are you waiting for me to answer a question?' });
  const chat = world.chatStarts[0];
  expect(chat).toContain('Answer status requests plainly');
  expect(chat).toContain('no card');
  expect(chat).toContain('if something waits on a card, name it');
  expect(chat).toContain('Don’t repeat a card in your text');
  expect(chat).toContain('also in updates and check-ins');
  expect(chat).toContain('never replaces a merge card, a permission prompt or a setting');
  expect(chat).toContain('start_job, schedule or delete_routine');
  expect(chat).toContain('ask with a card that names the level');
});
