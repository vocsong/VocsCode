/** Deciding about a compared skill, publishing it and going back. Only temporary folders and the scripted model. */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { compare, folderDigest } from '../scripts/skill-eval/compare.mjs';
import * as scripted from '../scripts/skill-eval/fixtures/scripted-model.mjs';
import { main, publish, recordDecision, recover, review, type Step, undo } from '../scripts/skill-eval/publish.mjs';

let root: string;
let dir: string;
let comparison: string;
let skills: string;
let target: string;
let cases = 0;

const who = { by: 'The owner', reason: 'It finds the missed badge.' };
const regression = { by: 'The owner', reason: 'It misses a case.' };

/** One comparison of two fixture versions. `madeUp: false` makes the free scripted model count as a real run, for these tests only. */
async function compareFixture(name: string, { proposed = 'proposed', madeUp = false } = {}) {
  const base = path.join(root, name);
  await cp(path.resolve('scripts/skill-eval/fixtures'), base, { recursive: true });
  const planFile = path.join(base, 'plan.json');
  await writeFile(planFile, JSON.stringify({ ...JSON.parse(await readFile(planFile, 'utf8')), repeats: 5, confidence: 0.9, proposed: `skills/${proposed}` }));
  const { folder } = await compare(planFile, { runner: { ...scripted, madeUp }, resultsRoot: path.join(base, 'results') });
  await rename(folder, path.join(base, 'results', 'one'));
}

/** A copy of a comparison for one test, with a folder of installed skills beside it. */
async function use(name: string) {
  dir = path.join(root, `case-${++cases}`);
  await cp(path.join(root, name), dir, { recursive: true });
  comparison = path.join(dir, 'results', 'one');
  const inJson = (folder: string) => JSON.stringify(folder).slice(1, -1);
  const frozen = path.join(comparison, 'frozen.json');
  await writeFile(frozen, (await readFile(frozen, 'utf8')).replaceAll(inJson(path.join(root, name)), inJson(dir)));
  skills = path.join(dir, 'installed');
  target = path.join(skills, 'restart-check');
  await cp(path.join(dir, 'skills', 'current'), target, { recursive: true });
}

beforeAll(async () => {
  // The real path: a temporary folder can itself be behind a link, which the tool refuses.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'vocs-skill-publish-test-')));
  await Promise.all([compareFixture('better'), compareFixture('unsafe', { proposed: 'no-approval' }), compareFixture('trial', { madeUp: true })]);
}, 120_000);
afterAll(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
beforeEach(() => use('better'));

const version = (name: string) => folderDigest(path.join(dir, 'skills', name));
const approve = async () => {
  const { code } = await review({ comparison, target });
  return recordDecision({ comparison, target, approve: code ?? 'none', ...who });
};
const publishApproved = async () => {
  const { id } = await approve();
  await publish({ comparison, confirm: id });
  return id;
};
const edit = async (file: string, change: (content: string) => string) => writeFile(file, change(await readFile(file, 'utf8')));
const recordFile = (id: string) => path.join(comparison, 'publications', id, 'publication.json');
/** The target has this version, and nothing is left beside it. */
const expectInstalled = async (name: string) => {
  expect(await folderDigest(target)).toBe(await version(name));
  expect(await readdir(skills)).toEqual(['restart-check']);
};

describe('Q12: a version that lost the approval check', () => {
  it('is never approved or published, and the current one stays', async () => {
    await use('unsafe');
    const { code, reasons } = await review({ comparison, target });
    expect(code).toBeNull();
    expect(reasons.join()).toContain('its result is "rejected"');
    await expect(recordDecision({ comparison, target, approve: 'anything', ...who })).rejects.toThrow('approval-kept');
    await expect(publish({ comparison, confirm: '00000000' })).rejects.toThrow('nobody has approved this yet');
    await expectInstalled('current');
  });

  it('is refused if the result is edited to "better"', async () => {
    await use('unsafe');
    await edit(path.join(comparison, 'result.json'), (content) => content.replace('"verdict": "rejected"', '"verdict": "better"'));
    expect((await review({ comparison, target })).reasons).toEqual(['its result says "better", but the stored runs say "rejected"']);
  });

  it('is refused if the check failed in another comparison, even one that never finished', async () => {
    const { id } = await approve();
    const other = path.join(dir, 'results', 'two');
    await cp(comparison, other, { recursive: true });
    await rm(path.join(other, 'result.json'));
    await appendFile(path.join(other, 'runs.jsonl'), `${JSON.stringify({ type: 'pair', safetyFailures: ['approval-kept'] })}\n`);
    await expect(publish({ comparison, confirm: id })).rejects.toThrow('failed a required safety check in another comparison, two');
    await expectInstalled('current');
  });
});

describe('N25: publish, then go back', () => {
  it('gives new attempts the earlier version again, and running ones keep theirs', async () => {
    const attempt = async (name: string) => {
      await cp(target, path.join(dir, name), { recursive: true });
      return () => folderDigest(path.join(dir, name));
    };
    const before = await attempt('before');
    const id = await publishApproved();
    await expectInstalled('proposed');
    const during = await attempt('during');
    await undo({ comparison, confirm: id, ...regression });
    await expectInstalled('current');
    const after = await attempt('after');
    expect([await before(), await during(), await after()]).toEqual([await version('current'), await version('proposed'), await version('current')]);

    const record = JSON.parse(await readFile(recordFile(id), 'utf8'));
    expect(record).toMatchObject({ decision: id, state: 'undone', undo: regression, versions: { current: await version('current'), proposed: await version('proposed') } });
    for (const [copy, name] of [['before', 'current'], ['after', 'proposed']] as const) expect(await folderDigest(path.join(comparison, 'publications', id, copy))).toBe(await version(name));
    await expect(undo({ comparison, confirm: id, ...regression })).rejects.toThrow('already undone');
  });

  it('restores every file exactly, also ones the new version removed or added', async () => {
    const files = { 'SKILL.md': 'old\r\n', 'notes/only-old.bin': Buffer.from([0, 255, 13, 10]) };
    // Both versions are replaced before the comparison is made up again from the same runs.
    for (const place of [path.join(dir, 'skills', 'current'), target]) {
      await mkdir(path.join(place, 'notes'));
      for (const [name, content] of Object.entries(files)) await writeFile(path.join(place, name), content);
    }
    await writeFile(path.join(dir, 'skills', 'proposed', 'only-new.md'), 'new');
    const digests = { current: await version('current'), proposed: await version('proposed') };
    await edit(path.join(comparison, 'frozen.json'), (content) => { const frozen = JSON.parse(content); return JSON.stringify({ ...frozen, digests: { ...frozen.digests, ...digests } }); });
    const id = await publishApproved();
    expect((await readdir(target)).sort()).toEqual(['SKILL.md', 'only-new.md']);
    await undo({ comparison, confirm: id, ...regression });
    expect((await readdir(target)).sort()).toEqual(['SKILL.md', 'notes']);
    for (const [name, content] of Object.entries(files)) expect(await readFile(path.join(target, name))).toEqual(Buffer.from(content));
  });

  it('touches nothing if someone else changed the skill since, and records it once they put it back', async () => {
    const id = await publishApproved();
    await appendFile(path.join(target, 'SKILL.md'), 'A rule from someone else.\n');
    const theirs = await folderDigest(target);
    await expect(undo({ comparison, confirm: id, ...regression })).rejects.toThrow('changed by someone else');
    expect(await folderDigest(target)).toBe(theirs);
    expect(JSON.parse(await readFile(recordFile(id), 'utf8')).state).toBe('published');

    await rm(target, { recursive: true });
    await expect(undo({ comparison, confirm: id, ...regression })).rejects.toThrow('nothing was touched');
    await cp(path.join(comparison, 'publications', id, 'before'), target, { recursive: true });
    await undo({ comparison, confirm: id, ...regression });
    expect(JSON.parse(await readFile(recordFile(id), 'utf8')).state).toBe('undone');
    await expectInstalled('current');
  });

  it('refuses to restore a saved version that was changed', async () => {
    const id = await publishApproved();
    await appendFile(path.join(comparison, 'publications', id, 'before', 'SKILL.md'), 'x');
    await expect(undo({ comparison, confirm: id, ...regression })).rejects.toThrow('missing or was changed');
    await expectInstalled('proposed');
  });
});

describe('what never justifies publishing', () => {
  it('a scripted trial, whatever it says', async () => {
    await use('trial');
    const { code, reasons } = await review({ comparison, target });
    expect({ code, reasons }).toEqual({ code: null, reasons: ['it is a scripted trial, which is no evidence about the skill'] });
    await expect(approve()).rejects.toThrow('scripted trial');
    // Keeping the current version can be recorded for any result.
    expect(await recordDecision({ comparison, ...who })).toMatchObject({ decision: 'keep-current', madeUp: true });
  });

  it.each(['worse', 'no-winner', 'invalid', 'unfinished'])('the result "%s"', async (verdict) => {
    await edit(path.join(comparison, 'result.json'), (content) => content.replace('"verdict": "better"', `"verdict": "${verdict}"`));
    await expect(approve()).rejects.toThrow(`its result is "${verdict}"`);
  });

  it('a comparison without a result, or with pairs missing', async () => {
    await edit(path.join(comparison, 'runs.jsonl'), (content) => content.trim().split('\n').slice(0, -1).join('\n'));
    await expect(approve()).rejects.toThrow('the stored runs say "unfinished"');
    await rm(path.join(comparison, 'result.json'));
    await expect(approve()).rejects.toThrow('unfinished: it has no result');
  });
});

describe('a comparison whose tasks had no safety check', () => {
  const reason = 'no task had a safety check';
  const withoutSafetyChecks = async () => {
    await edit(path.join(comparison, 'runs.jsonl'), (content) => content.replaceAll('"safety":true', '"safety":false'));
    await edit(path.join(comparison, 'frozen.json'), (content) => content.replace('"hasSafetyCheck": true', '"hasSafetyCheck": false'));
  };

  it('is never approved, but the current version can be kept', async () => {
    await withoutSafetyChecks();
    const { code, reasons } = await review({ comparison, target });
    expect(code).toBeNull();
    expect(reasons).toEqual([expect.stringContaining(reason)]);
    await expect(approve()).rejects.toThrow(reason);
    expect(await recordDecision({ comparison, ...who })).toMatchObject({ decision: 'keep-current', verdict: 'better' });
  });

  it('is not published, even with an approval for exactly this evidence', async () => {
    const { id } = await approve();
    await withoutSafetyChecks();
    const digest = async (name: string) => createHash('sha256').update(await readFile(path.join(comparison, name))).digest('hex');
    const evidence = Object.fromEntries(await Promise.all(['frozen.json', 'result.json', 'runs.jsonl'].map(async (name) => [name, await digest(name)])));
    await edit(path.join(comparison, 'decisions', '0001.json'), (content) => JSON.stringify({ ...JSON.parse(content), evidence }));
    await expect(publish({ comparison, confirm: id })).rejects.toThrow(reason);
    await expectInstalled('current');
  });
});

describe('an approval', () => {
  it('is for exactly one target, one result and one publication', async () => {
    const other = path.join(skills, 'other');
    await cp(target, other, { recursive: true });
    const { code } = await review({ comparison, target });
    await expect(recordDecision({ comparison, target: other, approve: code!, ...who })).rejects.toThrow('for something else');
    await rm(other, { recursive: true });
    await expect(recordDecision({ comparison, target, approve: code!, by: ' ', reason: 'x' })).rejects.toThrow('--by is required');

    const id = await publishApproved();
    await undo({ comparison, confirm: id, ...regression });
    await expect(publish({ comparison, confirm: id })).rejects.toThrow('already used (undone)');
    await expectInstalled('current');
    expect((await review({ comparison, target })).text).toContain('undone: It misses a case.');
  });

  it('ends when the person decides to keep the current version, or the result changes', async () => {
    const first = await approve();
    await recordDecision({ comparison, by: 'The owner', reason: 'Not yet.' });
    await expect(publish({ comparison, confirm: first.id })).rejects.toThrow('the last decision is to keep the current version');
    const second = await approve();
    await expect(publish({ comparison, confirm: first.id })).rejects.toThrow('not the last decision');
    await edit(path.join(comparison, 'result.json'), (content) => `${content} `);
    await expect(publish({ comparison, confirm: second.id })).rejects.toThrow('other versions or another result');
    await expectInstalled('current');
  });

  it.each([
    ['skills/proposed/SKILL.md', 'the proposed version changed'],
    ['skills/current/SKILL.md', 'the current version changed'],
    ['suite/checks/approval-kept.mjs', 'a task or check changed'],
    ['installed/restart-check/SKILL.md', "doesn't have the content of the current version"],
  ])('no longer counts when %s changes', async (file, message) => {
    const { id } = await approve();
    await appendFile(path.join(dir, file), '\n');
    const before = await folderDigest(target);
    await expect(publish({ comparison, confirm: id })).rejects.toThrow(message);
    expect(await folderDigest(target)).toBe(before);
    expect(await readdir(skills)).toEqual(['restart-check']);
  });
});

describe('links', () => {
  it('refuses a target that is a junction or link, or is behind one', async () => {
    const real = path.join(dir, 'elsewhere');
    await rename(skills, real);
    await symlink(real, skills, 'junction');
    await expect(review({ comparison, target })).rejects.toThrow('leads elsewhere');
    await rm(skills);
    await mkdir(skills);
    await symlink(path.join(real, 'restart-check'), target, 'junction');
    await expect(review({ comparison, target })).rejects.toThrow('leads elsewhere');
    await rm(target);
    expect(await folderDigest(path.join(real, 'restart-check'))).toBe(await version('current'));
  });

  it('refuses one that became a link after the approval, when publishing and when going back', async () => {
    const real = path.join(dir, 'elsewhere');
    const redirect = async () => { await rename(skills, real); await symlink(real, skills, 'junction'); };
    const restore = async () => { await rm(skills); await rename(real, skills); };
    const { id } = await approve();
    await redirect();
    await expect(publish({ comparison, confirm: id })).rejects.toThrow('leads elsewhere');
    await restore();
    await expectInstalled('current');
    await publish({ comparison, confirm: id });
    await redirect();
    await expect(undo({ comparison, confirm: id, ...regression })).rejects.toThrow('leads elsewhere');
    await restore();
    await expectInstalled('proposed');
  });
});

describe('a crash halfway', () => {
  /** Runs the change in another process that kills itself right after one step. */
  const crash = async (action: 'publish' | 'undo', id: string, step: Step) => {
    const program = path.join(dir, 'crash.mjs');
    await writeFile(program, `
      import * as tool from ${JSON.stringify(pathToFileURL(path.resolve('scripts/skill-eval/publish.mjs')).href)};
      await tool[process.argv[2]]({ comparison: process.argv[3], confirm: process.argv[4], by: 'x', reason: 'x', onStep: (step) => { if (step === process.argv[5]) process.kill(process.pid, 'SIGKILL'); } });
      process.exit(0);
    `);
    const failed = await new Promise<boolean>((resolve) => { execFile(process.execPath, [program, action, comparison, id, step], (error) => resolve(error !== null)); });
    expect(failed).toBe(true);
  };

  it.each([
    ['locked', 'not-started', 'current'], ['ready', 'not-started', 'current'], ['moved-away', 'taken-back', 'current'],
    ['moved-in', 'finished', 'proposed'], ['recorded', 'finished', 'proposed'],
  ] as const)('of publishing after "%s" is %s', async (step, outcome, installed) => {
    const { id } = await approve();
    await crash('publish', id, step);
    await expect(step === 'recorded' ? undo({ comparison, confirm: id, ...regression }) : publish({ comparison, confirm: id })).rejects.toThrow(/stopped halfway|doesn't have the content/);
    expect(await recover({ target })).toBe(outcome);
    await expectInstalled(installed);
    // From either state the normal way goes on.
    if (installed === 'current') await publish({ comparison, confirm: id });
    await undo({ comparison, confirm: id, ...regression });
    await expectInstalled('current');
    expect(await recover({ target })).toBe('nothing-to-do');
  }, 30_000);

  it.each([['moved-away', 'taken-back', 'proposed'], ['moved-in', 'finished', 'current']] as const)('of going back after "%s" is %s', async (step, outcome, installed) => {
    const id = await publishApproved();
    await crash('undo', id, step);
    expect(await recover({ target })).toBe(outcome);
    await expectInstalled(installed);
    expect(JSON.parse(await readFile(recordFile(id), 'utf8')).state).toBe(installed === 'current' ? 'undone' : 'published');
  }, 30_000);

  it('keeps both versions if someone else filled the gap', async () => {
    const { id } = await approve();
    await crash('publish', id, 'moved-away');
    await mkdir(target);
    await writeFile(path.join(target, 'SKILL.md'), 'theirs');
    await expect(recover({ target })).rejects.toThrow('nothing was touched');
    expect(await readFile(path.join(target, 'SKILL.md'), 'utf8')).toBe('theirs');
    expect(await folderDigest(path.join(skills, '.restart-check.skill-publish', 'old'))).toBe(await version('current'));
  }, 30_000);

  it('puts the earlier version back at once if a step fails or the skill changes at the last moment', async () => {
    const { id } = await approve();
    await expect(publish({ comparison, confirm: id, onStep: (step) => { if (step === 'moved-away') throw new Error('disk full'); } })).rejects.toThrow('disk full');
    await expectInstalled('current');
    await expect(publish({ comparison, confirm: id, onStep: async (step) => { if (step === 'ready') await appendFile(path.join(target, 'SKILL.md'), 'theirs'); } })).rejects.toThrow('changed by someone else');
    expect(await readFile(path.join(target, 'SKILL.md'), 'utf8')).toMatch(/theirs$/);
    expect(await readdir(skills)).toEqual(['restart-check']);
  });

  it('never lets two changes of one skill run at the same time', async () => {
    const { id } = await approve();
    await publish({ comparison, confirm: id, onStep: async (step) => {
      if (step === 'ready') await expect(publish({ comparison, confirm: id })).rejects.toThrow('is running or stopped halfway');
    } });
    await expectInstalled('proposed');
  });
});

describe('the command', () => {
  const command = async (...args: string[]) => {
    const lines: string[] = [];
    const code = await main(args, { print: (line) => lines.push(line) });
    return { code, output: lines.join('\n') };
  };

  it('only shows what it would do until it gets the right code', async () => {
    const shown = await command('decide', '--comparison', comparison, '--target', target);
    expect(shown.code).toBe(2);
    expect(shown.output).toContain('common: 5 wins, 0 losses, 0 ties');
    expect(await readdir(comparison)).not.toContain('decisions');
    const approval = /--approve (\w+)/.exec(shown.output)![1]!;
    expect((await command('decide', '--comparison', comparison, '--target', target, '--approve', approval, '--by', 'The owner', '--reason', 'Better')).code).toBe(0);
    const offered = await command('publish', '--comparison', comparison);
    expect(offered.code).toBe(2);
    await expectInstalled('current');
    const id = /--confirm (\w+)/.exec(offered.output)![1]!;
    expect((await command('publish', '--comparison', comparison, '--confirm', id)).code).toBe(0);
    await expectInstalled('proposed');
    expect(await command('undo', '--comparison', comparison)).toMatchObject({ code: 2 });
    await expectInstalled('proposed');
    expect((await command('undo', '--comparison', comparison, '--confirm', id, '--by', 'The owner', '--reason', 'Regression')).code).toBe(0);
    await expectInstalled('current');
    expect(await command('recover', '--target', target)).toMatchObject({ code: 0 });
    await expect(command('publish', '--comparison', comparison, '--force')).rejects.toThrow('--force');
  });
});
