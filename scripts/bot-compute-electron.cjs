// node scripts/bot-compute-electron.cjs [screenshot directory]
const { _electron } = require('playwright-core');
const { buildSync } = require('esbuild');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

async function check() {
  const bundle = buildSync({ entryPoints: ['scripts/bot-compute-fixture.tsx'], bundle: true,
    outfile: 'fixture.js', write: false, define: { 'process.env.NODE_ENV': '"production"' } });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compute-ui-'));
  let app;
  try {
    for (const file of bundle.outputFiles) fs.writeFileSync(path.join(dir, path.basename(file.path)), file.contents);
    fs.writeFileSync(path.join(dir, 'index.html'), `<link rel="stylesheet" href="fixture.css"><body style="background:#191c22;color:#edf0f6;font:14px system-ui"><div id="root"></div><script src="fixture.js"></script>`);
    fs.writeFileSync(path.join(dir, 'main.cjs'), `const {app,BrowserWindow}=require('electron');app.whenReady().then(()=>{global.win=new BrowserWindow({width:390,height:820});win.loadFile(require('path').join(__dirname,'index.html'))})`);
    app = await _electron.launch({ executablePath: require('electron'), args: [`--user-data-dir=${dir}`, path.join(dir, 'main.cjs')] });
    const page = await app.firstWindow();
    page.setDefaultTimeout(4000);
    const button = name => page.getByRole('button', { name, exact: true }).click();
    const shot = async name => {
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (process.argv[2]) await page.screenshot({ fullPage: true, path: path.join(process.argv[2], `${name}.png`) });
    };
    const last = () => page.evaluate(() => window.commands.at(-1));
    await page.waitForFunction(() => window.ready);
    assert.equal(await page.locator('button').count(), 0);
    await page.evaluate(() => window.publish({}));
    const picker = page.getByRole('combobox', { name: 'Run on' });
    await picker.waitFor();
    assert.equal(await picker.inputValue(), 'pc');
    const task = page.getByLabel('Task');
    await task.fill('Check the build');
    await page.evaluate(() => window.publish({ defaultMachine: 'mac' }));
    assert.equal(await task.inputValue(), 'Check the build');
    assert.equal(await picker.inputValue(), 'mac');
    await picker.selectOption('pc');
    await page.evaluate(() => window.publish({ defaultMachine: 'pc' }));
    await page.evaluate(() => window.publish({ defaultMachine: 'mac' }));
    assert.equal(await picker.inputValue(), 'pc');
    await picker.selectOption('mac');
    await page.evaluate(() => window.publish({ machines: [{ id: 'pc', label: 'PC', online: true, settings: {} }] }));
    assert.equal(await picker.inputValue(), '');
    assert(await page.getByRole('button', { name: 'Queue on machine' }).isDisabled());
    await page.evaluate(() => window.publish({}));
    assert.equal(await task.inputValue(), 'Check the build');
    assert.equal(await picker.inputValue(), 'mac');
    await shot('selection');
    await button('Queue on Mac');
    assert.deepEqual(await last(), { kind: 'start', machine: 'mac', prompt: 'Check the build' });
    await page.getByText('Machine settings', { exact: true }).click();
    await button('Enable hosting');
    assert.deepEqual(await last(), { kind: 'hosting', enabled: true, cap: 3 });
    await page.evaluate(() => window.publish({ hosting: true }));
    await button('Open pairing window');
    assert.deepEqual(await last(), { kind: 'pairingWindow', open: true });
    await page.evaluate(() => window.publish({ hosting: true, pairingWindowExpiresAt: Date.now() + 60000 }));
    await button('Close pairing window');
    assert.deepEqual(await last(), { kind: 'pairingWindow', open: false });
    for (const hosting of [true, false]) {
      await page.evaluate(hosting => window.publish({ hosting, pairingWindowExpiresAt: Date.now() + (hosting ? 250 : 60000),
        pairing: { id: 'expired', role: 'host', fingerprint: 'expired fingerprint', confirmed: false } }), hosting);
      await page.getByText('Pairing closed', { exact: true }).waitFor();
      assert.equal(await page.getByLabel('Fingerprints match').count(), 0);
    }
    for (const role of ['host', 'controller']) {
      await page.evaluate(role => window.publish({ hosting: role === 'host', pairingWindowExpiresAt: role === 'host' ? Date.now() + 60000 : undefined,
        pairing: { id: role, role, fingerprint: 'AB12'.repeat(16), confirmed: false } }), role);
      assert.equal(await page.getByLabel('Fingerprints match').isChecked(), false);
      await button('Confirm on this machine');
      assert.notEqual((await last()).pairing, role);
      await page.getByLabel('Fingerprints match').check();
      await shot(role);
      await button('Confirm on this machine');
      assert.equal((await last()).pairing, role);
    }
    await button('Link checkout');
    assert.equal((await last()).kind, 'link');
    await button('Revoke access');
    assert.equal((await last()).grant, 'grant');
    await page.getByText('Machine settings', { exact: true }).click();
    await page.evaluate(() => window.publish({ ambiguous: { request: 'q', prompt: 'Run the tests', candidates: ['pc', 'mac'] } }));
    assert.equal(await picker.inputValue(), '');
    await picker.selectOption('pc');
    await button('Run on PC');
    assert.deepEqual(await last(), { kind: 'resolve', request: 'q', machine: 'pc' });
    await page.evaluate(() => window.publish({ machines: [{ id: 'pc', label: 'PC', settings: {}, online: true, unavailable: 'Sign in' }] }));
    await page.getByLabel('Task').fill('Test');
    assert(await page.getByRole('button', { name: 'Run on PC' }).isDisabled());
    await page.evaluate(() => window.publish({ jobs: [{ id: 'queued', title: 'Build', machine: 'mac', label: 'Mac', delivery: 'unsent', connected: false, controls: [], history: [], state: 'Offline', lastUpdate: Date.now() }] }));
    await page.getByRole('combobox', { name: 'Move queued job' }).selectOption('pc');
    assert.deepEqual(await last(), { kind: 'retarget', job: 'queued', machine: 'pc' });
    await button('Cancel queued job');
    assert.equal((await last()).kind, 'cancel');
    await page.evaluate(() => window.live(false));
    await page.getByText(/Disconnected · last known/).waitFor();
    assert.equal(await page.getByText('Cancel queued job').count(), 0);
    await shot('offline');
    await button('Reconnect');
    assert.equal((await last()).kind, 'resume');
    await page.evaluate(() => window.live(true));
    await page.getByText('Reconnected').waitFor();
    assert.equal(await page.getByText('Build passed').count(), 1);
    await shot('live');
    await button('Approve');
    assert.deepEqual(await last(), { kind: 'answer', job: 'job', approval: 'merge', allow: true });
    console.log('PASS capability, selection, consent, links, revocation, disconnect and replay');
  } finally {
    await app?.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}
check().catch(error => { console.error(error); process.exitCode = 1; });
