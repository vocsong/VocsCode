import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const { scripts } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
};

describe('update script', () => {
  it('installs locked production and development dependencies before rebuilding', () => {
    expect(scripts.update).toBe('node scripts/update.mjs');
    const source = readFileSync(path.join(root, 'scripts/update.mjs'), 'utf8');
    expect(source).toMatch(/'pull', '--ff-only'[\s\S]*'ci', '--include=dev'[\s\S]*'run', 'build'[\s\S]*'start'/);
  });

  it.each(['install', 'build', 'interrupted', 'success'])('preserves a working install through %s', phase => {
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
          build: phase !== 'success' ? 'node -e "process.exit(2)"' : 'node build.cjs',
          start: 'node start.cjs',
        },
      }));
      writeFileSync(file('start.cjs'), `
        const other = require('node:child_process').spawnSync(process.execPath, ['scripts/update.mjs'],
          { encoding: 'utf8', timeout: 4000, env: { ...process.env, npm_execpath: 'unused' } });
        if (!other.stderr.includes('Another update or preview')) process.exit(1);
        console.log(123456);
      `);
      writeFileSync(file('build.cjs'), "require('fs').mkdirSync('out', {recursive:true})");
      writeFileSync(file('package-lock.json'), phase === 'install' ? 'invalid' :
        JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'update-fixture', version: '1.0.0' } } }));
      for (const command of ['git init -b main', 'git add package.json',
        'git -c user.name=test -c user.email=test@example.invalid commit -m init',
        'git config branch.main.remote .', 'git config branch.main.merge refs/heads/main']) {
        expect(run(command).status).toBe(0);
      }
      if (phase === 'interrupted') {
        const state = file('.vocs-update');
        mkdirSync(path.join(state, 'previous/node_modules'), { recursive: true });
        writeFileSync(path.join(state, 'v1'), 'vocs-code updater');
        writeFileSync(path.join(state, 'previous/node_modules/previous'), 'recovered');
      }
      // A real checkout-local executable holds its image open on Windows.
      // The updater must wait for its normal exit before replacing dependencies.
      const locked = phase === 'success' && process.platform === 'win32';
      const owners: Array<number | undefined> = [];
      if (locked) {
        const dist = file('node_modules/electron/dist');
        mkdirSync(dist, { recursive: true });
        const exe = path.join(dist, 'electron.exe');
        copyFileSync(process.execPath, exe);
        if (process.arch === 'x64') {
          const native = 'rollup.win32-x64-msvc.node';
          copyFileSync(path.join(root, 'node_modules/@rollup/rollup-win32-x64-msvc', native),
            file('node_modules/' + native));
          owners.push(spawn(process.execPath, ['-e', "require('./node_modules/" + native + "'); setTimeout(() => {}, 5000)"],
            { cwd: dir, stdio: 'ignore' }).pid);
        }
        owners.push(spawn(exe, ['-e', 'setTimeout(() => {}, 5000)'], { cwd: dir, stdio: 'ignore' }).pid);
      }
      const result = run('npm run update');
      if (locked) {
        const detected = result.stdout.match(/PIDs: ([\d, ]+)/)?.[1].split(', ').map(Number);
        expect(detected, result.stderr).toEqual(expect.arrayContaining(owners));
      }
      if (phase === 'interrupted') {
        expect(result.status).not.toBe(0);
        expect(readFileSync(file('node_modules/previous'), 'utf8')).toBe('recovered');
        return;
      }
      if (phase === 'success') {
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain('123456');
        expect(existsSync(file('node_modules/previous'))).toBe(false);
      } else {
        expect(result.status).not.toBe(0);
        expect(result.stdout).not.toContain('123456');
        expect(readFileSync(file('node_modules/previous'), 'utf8')).toBe('working');
        expect(readFileSync(file('out/previous'), 'utf8')).toBe('working');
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
