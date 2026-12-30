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
  expect(chat).toContain(`In an interactive turn, you must call ${tool}`);
  expect(chat).not.toContain('prefer the question picker');
  expect(chat).toContain('On background updates, defer the question until the user returns');
  expect(chat).not.toContain(other);
  expect(chat).toContain('one question per call');
  expect(chat).toContain('Wait for the answer');
  expect(chat).toContain('Skip is not consent');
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
    expect(chat).toContain('Only if the tool is unavailable, ask one question in text');
    expect(chat).toContain('A skipped or cancelled card is not an answer');
    expect(chat).toContain('only delivers direct user turns');
    expect(chat).toContain('never substitute commands');
    expect(chat).not.toMatch(/ask_user|AskUserQuestion|show the question card/);
  } else {
    expect(chat).toContain(`must call ${harness === 'pi' ? 'ask_user' : 'AskUserQuestion'}`);
    expect(chat).not.toContain(harness === 'pi' ? 'AskUserQuestion' : 'ask_user');
    expect(chat).not.toContain('ask_question');
    expect(chat).toContain('On background updates, defer the question');
  }
  expect(chat).not.toContain('Ask questions in text');
  expect(chat).toContain('required written request');
  expect(world.service.instructions(world.sessionOf(job))).not.toMatch(/ask_user|AskUserQuestion|ask_question/);
});

it('instructs the bot to distinguish status from blockers and keep permissions out of Q&A', async () => {
  const world = await makeWorld();
  const bot = await world.service.create(world.profile());
  await world.manager.send(bot.chatSessionId!, { text: 'Are you waiting for me to answer a question?' });
  const chat = world.chatStarts[0];
  expect(chat).toContain('Answer status requests plainly');
  expect(chat).toContain('no card');
  expect(chat).toContain('name the blocker');
  expect(chat).toContain('already open');
  expect(chat).toContain('tool is unavailable');
  expect(chat).toContain('Never ask during a check-in');
  expect(chat).toContain('not authorization');
  expect(chat).toContain('written request');
  expect(chat).toContain('start_job, schedule or delete_routine');
  expect(chat).toContain('write the level they want in chat');
  expect(chat).toContain('For authorization, including effort changes, the permission rules below take precedence');
});
