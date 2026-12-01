import { afterEach, expect, test, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PI_SDK_COMPATIBLE_VERSION, piNpmShimTarget, resolvePiSdkLaunch } from '../src/main/pi/sdk-runtime';

const temps: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function installation(root: string): string {
  const pi = path.join(root, 'node_modules', '@earendil-works', 'pi-coding-agent');
  mkdirSync(path.join(pi, 'dist', 'bundle'), { recursive: true });
  writeFileSync(path.join(pi, 'package.json'), JSON.stringify({
    name: '@earendil-works/pi-coding-agent', version: PI_SDK_COMPATIBLE_VERSION, bin: { pi: 'dist/bundle/cli.js' },
    exports: { '.': { import: './dist/index.js' } },
  }));
  writeFileSync(path.join(pi, 'dist', 'index.js'), '');
  writeFileSync(path.join(pi, 'dist', 'bundle', 'cli.js'), '#!/usr/bin/env node\n');
  return pi;
}

function fixture() {
  mkdirSync('.vocs-code', { recursive: true });
  const dir = mkdtempSync(path.resolve('.vocs-code/pi-sdk-resolution-'));
  temps.push(dir);
  const pi = installation(path.join(dir, 'selected'));
  installation(dir); // An unrelated install must never stand in for the selected executable.
  const resources = path.join(dir, 'Vocs Code.app', 'Contents', 'Resources', 'pi');
  mkdirSync(resources, { recursive: true });
  const worker = path.join(resources, 'sdk-worker.mjs');
  writeFileSync(worker, '');
  return { dir, pi, worker, runtime: (selected: string) => ({
    resolve: () => ({ path: selected, source: 'settings' as const }),
    resource: (...names: string[]) => path.join(path.dirname(resources), ...names),
  }) };
}

test('uses the SDK behind the selected npm entry, with a standalone Node and an unpacked worker', () => {
  const { dir, pi, worker, runtime } = fixture();
  const cli = path.join(pi, 'dist', 'bundle', 'cli.js');
  const selected = process.platform === 'win32' ? cli : path.join(dir, 'pi');
  if (selected !== cli) symlinkSync(cli, selected);
  const launch = resolvePiSdkLaunch(runtime(selected), { mode: 'catalog' });
  expect(path.basename(launch.command).toLowerCase()).toMatch(/^node(?:\.exe)?$/);
  expect(launch.args).toEqual([worker, pi, '{"mode":"catalog"}']);
});

const npmCmd = [
  '@ECHO off', 'SETLOCAL', 'CALL :find_dp0', 'IF EXIST "%dp0%\\node.exe" (',
  '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', ')',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js" %*',
].join('\r\n');

test('unpacks the npm Windows .cmd target without spawning a shell', () => {
  expect(piNpmShimTarget(npmCmd)).toBe('node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');
  expect(piNpmShimTarget('node "%OTHER_DIR%\\cli.js" %*')).toBeUndefined();
});

test('resolves an npm .cmd to the selected package without workspace resolution', () => {
  const { dir, pi, worker, runtime } = fixture();
  const shim = path.join(dir, 'selected', 'pi.cmd');
  writeFileSync(shim, npmCmd);
  const sibling = path.join(path.dirname(shim), 'node.exe');
  writeFileSync(sibling, '');
  const launch = resolvePiSdkLaunch(runtime(shim), { mode: 'catalog' });
  expect(launch.args).toEqual([worker, pi, '{"mode":"catalog"}']);
  if (process.platform === 'win32') expect(launch.command).toBe(sibling);
});

test('refuses a selected wrapper even if an unrelated SDK is installed locally', () => {
  const { dir, runtime } = fixture();
  const wrapper = path.join(dir, 'pi-wrapper');
  writeFileSync(wrapper, '#!/bin/sh\nexec pi "$@"\n');
  expect(() => resolvePiSdkLaunch(runtime(wrapper), { mode: 'catalog' })).toThrow(/selected Pi executable.*Set Pi SDK path/);
});

test('an explicit SDK package or executable works beside a CLI wrapper, but a bad override never falls back', () => {
  const { dir, pi, worker, runtime } = fixture();
  const cli = path.join(pi, 'dist', 'bundle', 'cli.js');
  const wrapper = path.join(dir, 'pi-wrapper');
  writeFileSync(wrapper, '#!/bin/sh\nexec pi "$@"\n');
  for (const sdkPath of [pi, cli]) {
    expect(resolvePiSdkLaunch(runtime(wrapper), { mode: 'catalog' }, sdkPath).args).toEqual([worker, pi, '{"mode":"catalog"}']);
  }
  expect(() => resolvePiSdkLaunch(runtime(cli), { mode: 'catalog' }, wrapper)).toThrow(/Set Pi SDK path/);
});

test('refuses legacy inline prompt text before constructing argv', () => {
  const { dir, pi, runtime } = fixture();
  const request = { mode: 'session' as const, sessionDir: dir, appendSystemPrompt: 'private\ninline instructions' };
  expect(() => resolvePiSdkLaunch(runtime(path.join(pi, 'dist', 'bundle', 'cli.js')), request)).toThrow(/prompt files.*absolute paths/);
});

test('does not use the Electron executable or a relative project PATH entry as Node', () => {
  const { pi, runtime } = fixture();
  vi.stubEnv('PATH', '.');
  expect(() => resolvePiSdkLaunch(runtime(path.join(pi, 'dist', 'bundle', 'cli.js')), { mode: 'catalog' })).toThrow(/Node.js is unavailable/);
});

test('trims sdkPath at launch and treats whitespace-only overrides as unset', () => {
  const { dir, pi, worker, runtime } = fixture();
  const cli = path.join(pi, 'dist', 'bundle', 'cli.js');
  const wrapper = path.join(dir, 'pi-wrapper');
  writeFileSync(wrapper, '#!/bin/sh\nexec pi "$@"\n');
  expect(resolvePiSdkLaunch(runtime(wrapper), { mode: 'catalog' }, `  ${pi}  `).args).toEqual([worker, pi, '{"mode":"catalog"}']);
  expect(resolvePiSdkLaunch(runtime(cli), { mode: 'catalog' }, '   ').args).toEqual([worker, pi, '{"mode":"catalog"}']);
});

test('finds Node inside quoted Windows PATH entries and beside a POSIX pi entry', () => {
  const { dir, pi, runtime } = fixture();
  const cli = path.join(pi, 'dist', 'bundle', 'cli.js');
  if (process.platform === 'win32') {
    const binDir = path.join(dir, 'Program Files', 'nodejs');
    mkdirSync(binDir, { recursive: true });
    const fakeNode = path.join(binDir, 'node.exe');
    writeFileSync(fakeNode, '');
    vi.stubEnv('PATH', `"${binDir}"`);
    expect(resolvePiSdkLaunch(runtime(cli), { mode: 'catalog' }).command).toBe(fakeNode);
  } else {
    const binDir = path.join(dir, 'nvm-bin');
    mkdirSync(binDir, { recursive: true });
    const piLink = path.join(binDir, 'pi');
    symlinkSync(cli, piLink);
    const siblingNode = path.join(binDir, 'node');
    writeFileSync(siblingNode, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('PATH', '');
    expect(resolvePiSdkLaunch(runtime(piLink), { mode: 'catalog' }).command).toBe(siblingNode);
  }
});
