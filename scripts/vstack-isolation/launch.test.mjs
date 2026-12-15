// Exercise the real, separately pinned executor before running any checks.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isolatedLaunch } from './node_modules/vstack/src/isolation.mjs';

await test('no credentials, network, shared host directories or Docker control', t => {
  const dir = mkdtempSync(join(tmpdir(),'launch-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const image = `sha256:${'d'.repeat(64)}`;
  const bundle = join(dir,'source.bundle');
  for (const reportPath of [undefined,join(dir,'result')]) {
    const launch = isolatedLaunch({isolationImage:image,bundle,reportPath,
      base:'a'.repeat(40),candidate:'b'.repeat(40),argv:['node','fixture.mjs']});
    assert.deepEqual(Object.keys(launch.env).sort(),['DOCKER_CONFIG','PATH']);
    assert.ok(launch.env.DOCKER_CONFIG.startsWith(join(dir,'docker-')));
    assert.ok(launch.args.includes(image));
    const args = launch.args.slice(0,launch.args.indexOf(image));
    for (const flag of ['--network=none','--cap-drop=ALL','--security-opt=no-new-privileges','--user=1000:1000','--rm','--pull=never']) {
      assert.ok(args.includes(flag),flag);
    }
    assert.deepEqual(args.filter(a => a.startsWith('--env')),['--env=CI=true','--env=NO_COLOR=1','--env=GIT_NO_REPLACE_OBJECTS=1']);
    assert.doesNotMatch(args.filter(a => !a.startsWith('--host=')).join(' '),/--privileged|(?:^| )-e|docker\.sock|--pid=host|--volume|GITHUB_/);
    const mounts = [`--mount=type=bind,src=${bundle},dst=/vstack-source.bundle,readonly`];
    if (reportPath) mounts.push(`--mount=type=bind,src=${reportPath},dst=/vstack-report`);
    assert.deepEqual(args.filter(a => a.startsWith('--mount')), mounts);
  }
});
