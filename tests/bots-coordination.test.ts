import { afterEach, expect, it, vi } from 'vitest';
import { closeWorlds, eventually, makeWorld, withJob } from './support/bots';

vi.mock('../src/main/harness/registry', () => ({ createAdapter: vi.fn() }));
afterEach(closeWorlds);

it.each(['pi', 'claude'] as const)('delivers coordination rules to %s through follow-up and restart', async (harness) => {
  const world = await makeWorld();
  const role = 'Check accessibility first.';
  const workers: (string | undefined)[] = [];
  let conversation: string | undefined;
  world.job = async ({ ctx, say }) => {
    workers.push(await ctx.appInstructions?.());
    say('Shared interface needs clearance.');
  };
  world.chat = async ({ ctx, call, text }) => {
    conversation = await ctx.appInstructions?.();
    if (text.includes('Continue integration')) {
      expect(await call('message_job', { job: world.jobOf('Fix contrast').id, text: 'Interface landed. Recheck.' })).toMatchObject({ ok: true });
    }
  };
  const { chat, job } = await withJob(world, 'Fix contrast', { harness, role });
  await world.manager.send(chat, { text: 'Continue integration' });
  await eventually(() => expect(workers).toHaveLength(2));
  const again = await world.restart();
  const loaded = (id: string) => again.service.instructions(again.manager.get(id)!);
  for (const prompt of [conversation, loaded(chat)]) {
    expect(prompt).toContain(role);
    expect(prompt).toContain('Before start_job');
    expect(prompt).toContain('concrete significant risk');
    expect(prompt).toContain('likely cost');
    expect(prompt).toContain('Silence is not consent');
    expect(prompt).toContain('independent work in parallel within capacity');
    expect(prompt).toContain('Use after only when the whole job must wait');
    expect(prompt).toContain('gate only the conflicting step');
    expect(prompt).toContain('Land prerequisites first');
    expect(prompt).toContain('revalidate against those changes');
    expect(prompt).toContain('Distinguish capacity queues, same-folder serialization and actual dependencies from reported state');
    expect(prompt).toContain('never guess or override the scheduler');
    expect(prompt).toContain('avoid circular waits');
    expect(prompt).toContain('use message_job when allowed to sequence or clear that step');
    expect(prompt).toContain('merge order');
    expect(prompt).toContain('never replaces');
  }
  for (const prompt of [conversation, loaded(chat), ...workers, loaded(job.sessionIds[0]!)]) {
    expect(prompt).toContain('smallest meaningful focused check');
    expect(prompt).toContain('independent reviewers');
    expect(prompt).toContain('explicit user choice');
    expect(prompt).toContain('playbook');
    expect(prompt).toContain('mandatory repository gates');
  }
  for (const prompt of [...workers, loaded(job.sessionIds[0]!)]) {
    expect(prompt).toContain(role);
    expect(prompt).toContain('clearance before');
    expect(prompt).toContain('report promptly');
    expect(prompt).not.toContain('rerun affected checks');
    expect(prompt).toContain('unrelated work');
    expect(prompt).toContain('end the turn with the question rather than polling or holding a slot');
    expect(prompt).toContain('never replaces');
    expect(prompt).not.toContain('message_job');
  }
});
