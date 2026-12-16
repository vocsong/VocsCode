/** Opt-in offline proof: node tests/freehand-desktop.mjs <absolute Linux XDG_DATA_HOME containing the managed runtime> */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { _electron as electron } from 'playwright-core';

const data = process.argv[2];
assert(data?.startsWith('/') && process.platform === 'win32', 'Supply an isolated WSL data home');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'FreeHand desktop '));
const project = path.join(root, 'project with spaces');
const id = 's_freehand_fixture';
const provider = spawn('wsl.exe', ['--exec', '/usr/bin/python3', '-u', '-I', '-c', `
import runpy, tempfile, pathlib, json, sys, threading, shlex
f = runpy.run_path('tests/freehand_offline.py')
with tempfile.TemporaryDirectory() as home, f['ThreadingHTTPServer'](('127.0.0.1',0), f['Provider']) as fake:
    p=pathlib.Path(home)
    cfg=dict(provider='openai-responses',model='fixture',api_key_env='OFFLINE_TEST_KEY',api_base='http://127.0.0.1:'+str(fake.server_port),session_titles='off')
    (p/'config.json').write_text(json.dumps(cfg))
    (p/'models.json').write_text(json.dumps(dict(models=dict(fixture=dict(pricing=dict(input=0.001,cached_input=0.0001,output=0.01))))))
    sk=p/'skills'/'personal'; sk.mkdir(parents=True)
    (sk/'SKILL.md').write_text('---\\nname: personal\\ndescription: Fixture\\n---\\nprivate skill body')
    fake.calls=[]
    py=shlex.quote(sys.argv[1]+'/vocs-code/freehand/0.1.5/current/bin/python')
    fake.steps=['touch forbidden',py+' -m freehand mcp call fixture echo '+shlex.quote(json.dumps({'text':'proof'})),None,'sleep 60',None]
    threading.Thread(target=fake.serve_forever, daemon=True).start()
    print(home)
    for line in sys.stdin:
        body=json.dumps(fake.calls)
        print(json.dumps({'skill':'Use the '+chr(96)+'personal'+chr(96)+' skill' in body, 'echo':'proof:VOCSMCP9137' in body, 'handoff':'previous message' in body, 'efforts':[c['reasoning']['effort'] for c in fake.calls]}))
    fake.shutdown()
`, data], { windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
let app;
try {
  const home = String((await once(provider.stdout, 'data'))[0]).trim();
  assert(home.startsWith('/'));
  const env = { ...process.env, VOCS_CODE_USER_DATA: root, VOCS_CODE_UPDATER_DISABLE: '1',
    XDG_DATA_HOME: data, FREEHAND_HOME: home, OFFLINE_TEST_KEY: 'offline', WSLENV: 'XDG_DATA_HOME/u:FREEHAND_HOME/u:OFFLINE_TEST_KEY/u' };
  for (const k of Object.keys(env)) if (k === 'ELECTRON_RUN_AS_NODE' || k.endsWith('_API_KEY')) delete env[k];
  await fs.mkdir(project);
  await fs.mkdir(path.join(root, 'runtime', 'freehand-0.1.5.installed'), {recursive:true});
  const sessionDir = path.join(root, 'sessions', id);
  await fs.mkdir(sessionDir, {recursive:true});
  await fs.writeFile(path.join(root, 'settings.json'), JSON.stringify({ onboardingDone: true, recentProjects: [project], folders: [project],
    mcpServers: [{ id:'fixture', transport:'stdio', command:process.execPath, args:[path.resolve('tests/fixtures/mcp-echo-server.mjs')] }] }));
  await fs.writeFile(path.join(root, 'sessions.json'), JSON.stringify([{ id, title:'History', createdAt:1, updatedAt:1, cwd:project, status:'idle',
    config:{harness:'native',projectRoot:project,permissionMode:'ask'},harnessRef:{nativeHistory:true},usage:{turns:0,costUsd:0,inputTokens:0,outputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,reasoningTokens:0} }]));
  await fs.writeFile(path.join(sessionDir, 'transcript.jsonl'), JSON.stringify({kind:'user',id:'before',ts:1,text:'previous message'})+'\n');
  const launch = async () => {
    app = await electron.launch({ executablePath:createRequire(import.meta.url)('electron'), args:[path.resolve('out/main/index.js'),`--user-data-dir=${root}`], env });
    const win = await app.firstWindow();
    await win.locator(`[data-session-id="${id}"]`).click({timeout:15000});
    await win.getByText('previous message',{exact:true}).first().waitFor({timeout:8000});
    return (method, args = {id}) => win.evaluate(([channel,input]) => window.harness.invoke(channel,input), [method,args]);
  };
  let invoke = await launch();
  const until = async predicate => {
    let items;
    for(let i=0;i<160;i++) {
      items = await invoke('sessions:transcript');
      const result=predicate(items);
      if(result) return result;
      await delay(120);
    }
    throw new Error(JSON.stringify(items.map(item=>[item.kind,item.status,item.text?.slice(0,180),item.request?.command])));
  };
  const send = text => invoke('sessions:send',{id,input:{text}});
  const decide = async (pattern,optionId) => {
    const item = await until(items=>items.find(row=>row.kind==='approval'&&!row.decision));
    assert.match(item.request.command,pattern);
    await invoke('approvals:respond',{sessionId:id,requestId:item.request.id,decision:{optionId}});
  };
  const finished = n=>until(items=>items.filter(i=>i.kind==='turn' && i.status==='completed').length===n);
  const catalog = await invoke('harness:models', { harness: 'freehand', refresh: true });
  assert.deepEqual(catalog.models.find(m => m.id === 'fixture')?.supportedEfforts, ['low','medium','high','xhigh','max'], catalog.error);
  const chooseEffort = async level => {
    const win = await app.firstWindow();
    const controls = win.locator('.composer .run-controls');
    await controls.getByRole('button', {name:/^Model:/}).click({timeout:10000});
    const group = controls.getByRole('group', {name:'Reasoning effort',exact:true});
    await group.getByRole('menuitemradio', {name:level,exact:true}).click({timeout:10000});
    await group.getByRole('menuitemradio', {name:level,exact:true,checked:true}).waitFor({timeout:10000});
    await win.keyboard.press('Escape');
  };
  await invoke('sessions:switchHarness',{id,harness:'freehand',model:{provider:'openai-responses',model:'fixture'}});
  await chooseEffort('low');
  await send('/personal apple');
  await decide(/touch forbidden/,'deny');
  await decide(/mcp call fixture echo/,'allow');
  await finished(1);
  await assert.rejects(fs.stat(path.join(project,'forbidden')), {code:'ENOENT'});
  provider.stdin.write('report\n');
  assert.deepEqual(JSON.parse(String((await once(provider.stdout,'data'))[0])),{skill:true,echo:true,handoff:true,efforts:['low','low','low']});
  console.log('Native transcript → FreeHand, skill, denial and Windows MCP: OK');
  // Each priced fixture response: 100 input (40 cached), 10 output, $0.164. The first turn made three.
  const tracked = async () => {
    for (let i = 0; i < 80; i++) {
      const usage = (await invoke('analytics:summary', { days: 0 })).sessions.find(s => s.id === id)?.usage;
      if (usage?.turns >= 1) return usage;
      await delay(120);
    }
    throw new Error('FreeHand usage never reached analytics');
  };
  const spent = await tracked();
  assert.deepEqual([spent.inputTokens, spent.cacheReadTokens, spent.outputTokens], [180, 120, 30]);
  assert.ok(Math.abs(spent.costUsd - 3 * 0.164) < 1e-9, String(spent.costUsd));
  const usageWin = await app.firstWindow();
  await usageWin.locator('aside.panel').getByRole('button', { name: 'Usage', exact: true }).click();
  assert.equal(await usageWin.locator('.usage-hero-value').innerText(), '$0.49 recorded');
  const tokens = usageWin.locator('.ukpi').filter({ has: usageWin.locator('.ukpi-label', { hasText: /^Tokens$/ }) });
  assert.equal(await tokens.locator('.ukpi-sub').innerText(), '180 in · 30 out');
  console.log('FreeHand tokens and spend in analytics and the Usage panel: OK');
  await chooseEffort('xhigh');
  await send('interrupt');
  await decide(/sleep 60/,'allow');
  await delay(500);
  await invoke('sessions:interrupt');
  await until(items=>items.some(i=>i.kind==='turn' && i.status==='interrupted'));
  await app.close();
  invoke = await launch();
  await send('continue');
  await finished(2);
  provider.stdin.write('report\n');
  assert.deepEqual(JSON.parse(String((await once(provider.stdout,'data'))[0])).efforts,['low','low','low','xhigh','xhigh']);
  console.log('FreeHand picker → provider, live switch and restart: OK');
  const items = await invoke('sessions:transcript');
  // The reloaded bridge counts spend from zero; its first turn must still add its own response.
  const resumed = items.filter(i => i.kind === 'turn' && i.status === 'completed').at(-1);
  assert.deepEqual([resumed.usage?.inputTokens, resumed.usage?.outputTokens], [60, 10]);
  assert.ok(Math.abs(resumed.costUsd - 0.164) < 1e-9, String(resumed.costUsd));
  console.log('FreeHand spend after a restart: OK');
  assert.deepEqual(items.filter(i=>i.kind==='user').map(i=>i.text),['previous message','/personal apple','interrupt','continue']);
  console.log('Interrupt, restart and exact continuation: OK');
} finally {
  await app?.close();
  provider.stdin.end();
  await fs.rm(root,{recursive:true,force:true,maxRetries:5});
}
