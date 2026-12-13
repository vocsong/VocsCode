import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const controller = resolve(root, 'scripts/vstack-isolation/controller.mjs');
const workflow = resolve(root, '.github/workflows/vstack-isolation.yml');
const base = 'a'.repeat(40), head = 'b'.repeat(40);
const approval = { number: 42, base, head, task: { version: 2, id: 'fixture' } };
const pr = { number:42, state:'open', base:{ref:'develop',sha:base,repo:{full_name:'vocsong/VocsCode'}}, head:{sha:head} };

it('has a manual key-free verification workflow, not a privileged PR trigger', () => {
  expect(existsSync(workflow)).toBe(true);
  const source = readFileSync(workflow, 'utf8');
  expect(source).toContain('workflow_dispatch:');
  expect(source).not.toMatch(/pull_request_target|secrets\.|write-all|id-token:|--runner-key|persist-credentials: true/);
  expect(source).toContain('persist-credentials: false');
  expect(source).toContain('npm ci --ignore-scripts');
  expect(source).toContain('--iidfile');
  expect(source).not.toContain('vocscode-checks:pilot');
});

function plan(input: unknown) {
  return JSON.parse(execFileSync(process.execPath, [controller, 'inspect'], {
    cwd:root, input:JSON.stringify(input), encoding:'utf8', stdio:['pipe','pipe','pipe']
  })) as {args:string[]; base:string; head:string};
}
const image = `sha256:${'d'.repeat(64)}`;
const request = { ref:'refs/heads/develop', sha:base, number:'42', pr, approval, image };
it('runs the host verifier with the base policy and an immutable image, never host fallback', () => {
  const {args} = plan(request);
  expect(args.slice(0,2)).toEqual([resolve(root,'scripts/vstack-isolation/node_modules/vstack/cli/vstack.mjs'),'verify']);
  expect(args.slice(args.indexOf('--isolation-image'))).toEqual(['--isolation-image',image]);
  expect(args).toEqual(expect.arrayContaining(['--policy-from-base','.vstack/policy.json','--task-sha256',base,head]));
  expect(args).not.toContain('--runner-key');
  for (const invalid of [undefined, '', 'latest', image.slice(0,-1), image.toUpperCase()]) {
    expect(() => plan({...request,image:invalid})).toThrow();
  }
});
it('pins the protected branch and exact owner-approved task, head and PR', () => {
  expect(plan(request)).toMatchObject({base,head});
  for (const patch of [{number:'42;echo'}, {sha:head}, {ref:'refs/heads/other'}, {approval:null},
    {approval:{...approval,head:base}}, {approval:{...approval,number:12}}, {pr:{...pr,state:'closed'}},
    {approval:{...approval,base:head}}, {approval:{...approval,task:{version:1,id:'fixture'}}},
    {approval:{...approval,task:{version:2}}}, {pr:{...pr,base:{...pr.base,repo:{full_name:'other/repo'}}}},
    {pr:{...pr,base:{...pr.base,ref:'other'}}}, {pr:{...pr,head:{sha:'bad'}}}]) {
    expect(() => plan({...request,...patch})).toThrow();
  }
});

it('checks the actual executor launch against its dedicated dependency lock before running the pilot', () => {
  const required = readFileSync(resolve(root,'.github/workflows/ci.yml'),'utf8').split('  static:')[1]?.split(/^  \w[\w-]*:/m)[0];
  for (const source of [required, readFileSync(workflow, 'utf8')]) {
    expect(source).toMatch(/working-directory: scripts\/vstack-isolation\s+run: \|\s+npm ci --ignore-scripts --include=dev[^\n]*\n\s+node --test launch\.test\.mjs/);
  }
  const lock = JSON.parse(readFileSync(resolve(root,'scripts/vstack-isolation/package-lock.json'),'utf8'));
  expect(lock.packages['node_modules/vstack'].resolved).toMatch(/^https:\/\/codeload\.github\.com\/vocsong\/vstack\/tar\.gz\/[0-9a-f]{40}$/);
  expect(lock.packages['node_modules/vstack'].integrity).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
});
