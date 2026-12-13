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
});

function plan(input: unknown) {
  return JSON.parse(execFileSync(process.execPath, [controller, 'inspect'], {
    cwd:root, input:JSON.stringify(input), encoding:'utf8', stdio:['pipe','pipe','pipe']
  })) as {args:string[]; base:string; head:string};
}
const request = { ref:'refs/heads/develop', sha:base, number:'42', pr, approval };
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

it('gives the container neither credentials, a network, host write access nor Docker control', () => {
  const {args} = plan(request);
  expect(args).toEqual(expect.arrayContaining(['--network=none','--cap-drop=ALL','--security-opt=no-new-privileges','--user=1000:1000','--rm']));
  expect(args.join(' ')).not.toMatch(/--privileged|--env|(?:^| )-e|docker\.sock|--pid=host|--volume|GITHUB_/);
  expect(args.filter(a=>a.startsWith('--mount'))).toHaveLength(1);
  expect(args.find(a=>a.startsWith('--mount'))).toMatch(/,readonly$/);
});
