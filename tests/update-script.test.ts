import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const { scripts } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

// Keep real lock holders alive until the updater reports them, not for a fixed
// startup window. A junction forces detection by physical dependency path.
async function updateWithLocks(dir: string) {
  const modules = path.join(dir, 'dependencies');
  renameSync(path.join(dir, 'node_modules'), modules);
  symlinkSync(modules, path.join(dir, 'node_modules'), 'junction');
  const hold = (exe: string, setup = '') => spawn(exe, ['-e', `${setup}
    process.stdin.resume(); console.log('ready'); setTimeout(() => process.exit(1), 25000).unref();
  `], { cwd: dir });
  const owners: ReturnType<typeof hold>[] = [];
  try {
    for (const name of ['electron/dist/electron.exe', 'helper.exe']) {
      const exe = path.join(modules, name);
      mkdirSync(path.dirname(exe), { recursive: true });
      copyFileSync(process.execPath, exe);
      owners.push(hold(exe));
    }
    if (process.arch === 'x64') {
      const native = 'rollup.win32-x64-msvc.node';
      copyFileSync(path.join(root, 'node_modules/@rollup/rollup-win32-x64-msvc', native), path.join(modules, native));
      owners.push(hold(process.execPath, `require('./node_modules/${native}');`));
    }
    await Promise.all(owners.map(owner => once(owner.stdout, 'data')));
    const child = spawn('npm run update', {
      cwd: dir, shell: true, timeout: 25_000,
      env: { ...process.env, ELECTRON_EXEC_PATH: process.execPath, npm_config_offline: 'true' },
    });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', data => { stderr += data; });
    child.stdout.on('data', data => {
      stdout += data;
      if (stdout.includes('PIDs:')) for (const owner of owners) owner.stdin.end();
    });
    const [status] = await once(child, 'close');
    const detected = stdout.match(/PIDs: ([\d, ]+)/)?.[1].split(', ').map(Number);
    expect(detected, stderr).toEqual(expect.arrayContaining(owners.map(owner => owner.pid)));
    return { status, stdout, stderr };
  } finally {
    await Promise.all(owners.map(async owner => {
      owner.stdin.end();
      if (owner.exitCode === null) await once(owner, 'exit');
    }));
  }
}

describe('update script', () => {
  it('installs locked production and development dependencies before rebuilding', () => {
    expect(scripts.update).toBe('node scripts/update.mjs');
    const source = readFileSync(path.join(root, 'scripts/update.mjs'), 'utf8');
    expect(source).toMatch(/'pull', '--ff-only'[\s\S]*'ci', '--include=dev'[\s\S]*'run', 'build'[\s\S]*'start'/);
  });

  it.each(['install', 'build', 'interrupted', 'orphan', 'success'])('preserves a working install through %s', async phase => {
    const dir = mkdtempSync(path.join(tmpdir(), 'vocs-update-'));
    const run = (command: string) => spawnSync(command, {
      cwd: dir, shell: true, encoding: 'utf8', timeout: 25_000,
      env: { ...process.env, ELECTRON_EXEC_PATH: process.execPath, npm_config_offline: 'true' },
    });
    try {
      mkdirSync(path.join(dir, 'scripts'));
      const updater = 'scripts/update.mjs';
      if (existsSync(path.join(root, updater))) {
        writeFileSync(path.join(dir, updater), readFileSync(path.join(root, updater)));
      }
      const file = (name: string) => path.join(dir, name);
      mkdirSync(file('node_modules'));
      mkdirSync(file('out'));
      writeFileSync(file('node_modules/previous'), 'working');
      writeFileSync(file('out/previous'), 'working');
      writeFileSync(file('package.json'), JSON.stringify({
        name: 'update-fixture', version: '1.0.0',
        scripts: {
          update: scripts.update,
          build: 'node build.cjs',
          npmPath: 'node -p "process.env.npm_execpath"',
          start: 'node start.cjs',
        },
      }));
      writeFileSync(file('start.cjs'), `
        const other = require('node:child_process').spawnSync(process.execPath, ['scripts/update.mjs'],
          { encoding: 'utf8', timeout: 4000, env: { ...process.env, npm_execpath: 'unused' } });
        if (!other.stderr.includes('Another update or preview')) process.exit(1);
        console.log('preview arguments:', JSON.stringify(process.argv.slice(2)));
        console.log(123456);
      `);
      writeFileSync(file('build.cjs'), `
        const fs = require('node:fs');
        fs.mkdirSync('out', {recursive:true});
        fs.mkdirSync('relay/public/dashboard', {recursive:true});
        fs.writeFileSync('relay/public/dashboard/index.html', 'replacement');
        if (${phase !== 'success'}) process.exit(2);
      `);
      writeFileSync(file('package-lock.json'), phase === 'install' ? 'invalid' :
        JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'update-fixture', version: '1.0.0' } } }));
      for (const command of ['git init -b main', 'git add package.json',
        'git -c user.name=test -c user.email=test@example.invalid commit -m init',
        'git config branch.main.remote .', 'git config branch.main.merge refs/heads/main']) {
        expect(run(command).status).toBe(0);
      }
      if (phase === 'orphan') {
        // Leave a real npm build running after only its updater exits.
        writeFileSync(file('build.cjs'), `
            const fs = require('node:fs');
            if (fs.existsSync('writing')) process.exit(2);
            fs.writeFileSync('writing', '');
            const timer = setInterval(() => {
              if (!fs.existsSync('release')) return;
              clearInterval(timer);
              fs.mkdirSync('out', {recursive:true});
              fs.writeFileSync('out/previous', 'partial');
              fs.writeFileSync('done', '');
            }, 30);
            setTimeout(() => process.exit(1), 20000).unref();
        `);
        const npm_execpath = run('npm run --silent npmPath').stdout.trim();
        const options = { cwd: dir, env: { ...process.env, npm_execpath, npm_config_offline: 'true', ELECTRON_EXEC_PATH: process.execPath } };
        const first = spawn(process.execPath, [updater], { ...options, stdio: ['ignore', 'ignore', 'pipe'] });
        let error = '';
        first.stderr.on('data', data => { error += data; });
        const exited = once(first, 'exit');
        const wait = async (name: string) => {
          const deadline = Date.now() + 10_000;
          while (!existsSync(file(name)) && Date.now() < deadline) {
            if (name === 'writing' && first.exitCode !== null) break;
            await sleep(30);
          }
          expect(existsSync(file(name)), error || name).toBe(true);
        };
        try {
          await wait('writing');
          first.kill();
          await exited;
          const retry = spawnSync(process.execPath, [updater], { ...options, encoding: 'utf8', timeout: 8000 });
          expect(retry.stderr).toContain('Another update');
          expect(readFileSync(file('.vocs-update/previous/out/previous'), 'utf8')).toBe('working');
        } finally {
          writeFileSync(file('release'), '');
          if (existsSync(file('writing'))) await wait('done');
        }
        const deadline = Date.now() + 8000;
        let retry;
        do {
          await sleep(50);
          retry = spawnSync(process.execPath, [updater], { ...options, encoding: 'utf8', timeout: 8000 });
        } while (retry.stderr.includes('Another update') && Date.now() < deadline);
        expect(retry.stderr).toContain('Failed: run build');
        expect(readFileSync(file('out/previous'), 'utf8')).toBe('working');
        return;
      }
      if (phase === 'interrupted') {
        const state = file('.vocs-update');
        mkdirSync(path.join(state, 'previous/node_modules'), { recursive: true });
        writeFileSync(path.join(state, 'v1'), 'vocs-code updater');
        writeFileSync(path.join(state, 'previous/node_modules/previous'), 'recovered');
      }
      const result = phase === 'success' && process.platform === 'win32'
        ? await updateWithLocks(dir) : run('npm run update');
      if (phase === 'interrupted') {
        expect(result.status).not.toBe(0);
        expect(readFileSync(file('node_modules/previous'), 'utf8')).toBe('recovered');
        return;
      }
      if (phase === 'success') {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('123456');
        expect(result.stdout).toContain('preview arguments: ["--skipBuild"]');
        expect(existsSync(file('node_modules/previous'))).toBe(false);
      } else {
        expect(result.status).not.toBe(0);
        expect(result.stdout).not.toContain('123456');
        expect(readFileSync(file('node_modules/previous'), 'utf8')).toBe('working');
        expect(readFileSync(file('out/previous'), 'utf8')).toBe('working');
        expect(existsSync(file('relay/public/dashboard'))).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 35_000);

  it.each([
    { name: 'restores a missing Electron runtime', executable: '' },
    { name: 'preserves an explicit Electron executable', executable: process.execPath },
  ])('$name before preview', ({ executable }) => {
    const checkout = mkdtempSync(path.join(tmpdir(), 'vocs-code-start-'));
    try {
      const bin = path.join(checkout, 'node_modules', '.bin');
      const electron = path.join(checkout, 'node_modules', 'electron');
      const runtimeMarker = path.join(electron, 'path.txt');
      mkdirSync(bin, { recursive: true });
      mkdirSync(electron);
      writeFileSync(path.join(checkout, 'package.json'), JSON.stringify({ scripts }));
      writeFileSync(path.join(electron, 'index.js'), `
        require('node:fs').writeFileSync(${JSON.stringify(runtimeMarker)}, 'electron');
      `);
      writeFileSync(path.join(checkout, 'preview.cjs'), `
        const { existsSync } = require('node:fs');
        if (!process.env.ELECTRON_EXEC_PATH && !existsSync(${JSON.stringify(runtimeMarker)})) {
          throw new Error('Electron uninstall');
        }
        console.log('preview started');
      `);
      writeFileSync(path.join(bin, 'electron-vite.cmd'), '@node "%~dp0..\\..\\preview.cjs" %*\r\n');
      writeFileSync(
        path.join(bin, 'electron-vite'),
        '#!/bin/sh\nexec node "$(dirname "$0")/../../preview.cjs" "$@"\n',
        { mode: 0o755 },
      );

      const result = spawnSync('npm start', {
        cwd: checkout,
        shell: true,
        encoding: 'utf8',
        env: { ...process.env, ELECTRON_EXEC_PATH: executable },
        timeout: 10_000,
      });

      expect(result.status, result.error?.message ?? result.stderr).toBe(0);
      expect(result.stdout).toContain('preview started');
      expect(existsSync(runtimeMarker)).toBe(!executable);
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });
});
