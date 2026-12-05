#!/usr/bin/env node
/**
 * Fast post-edit lint and suggestion hook for coding agents (.claude/settings.json PostToolUse).
 *
 * Reads the edited file path from CLI argv[2] or Claude Code hook JSON on stdin
 * (`tool_input.file_path`). When the file is a tracked source/script/test TS/JS file, runs
 * single-file oxlint (syntax/React/Vitest/Import rules, <150ms) and `scripts/lint-suggest.mjs --quiet`
 * so issues and determinism hints surface immediately during editing.
 *
 * Always exits 0 (advisory) so work-in-progress multi-step edits are never blocked.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '..');
const LINTABLE = /^(src|relay\/src|scripts|tests)\/.*\.(ts|tsx|mts|cts|mjs)$/;

function readTargetPath() {
  if (process.argv[2]) return process.argv[2];
  if (process.stdin.isTTY) return undefined;
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (!raw) return undefined;
    const payload = JSON.parse(raw);
    return payload?.tool_input?.file_path ?? payload?.file_path;
  } catch {
    return undefined;
  }
}

function toRepoRel(filePath) {
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(REPO_ROOT, filePath);
  const rel = path.relative(REPO_ROOT, abs).split(path.sep).join('/');
  if (!rel || /^\.\.(?:\/|$)/.test(rel) || !existsSync(abs)) return undefined;
  return rel;
}

function resolveOxlintBin() {
  try {
    const req = createRequire(path.join(REPO_ROOT, 'package.json'));
    const pkgDir = path.dirname(req.resolve('oxlint/package.json'));
    const bin = path.join(pkgDir, 'bin', 'oxlint');
    return existsSync(bin) ? bin : undefined;
  } catch {
    return undefined;
  }
}

function main() {
  const target = readTargetPath();
  if (!target) return;
  const rel = toRepoRel(target);
  if (!rel || !LINTABLE.test(rel)) return;

  const oxlintBin = resolveOxlintBin();
  if (oxlintBin) {
    const lint = spawnSync(
      process.execPath,
      [oxlintBin, '--report-unused-disable-directives', rel],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 },
    );
    const out = `${lint.stdout ?? ''}${lint.stderr ?? ''}`.trim();
    if (lint.status !== 0 && out) process.stderr.write(`[post-edit-lint] ${rel}\n${out}\n`);
  }

  const suggestScript = path.join(REPO_ROOT, 'scripts', 'lint-suggest.mjs');
  if (existsSync(suggestScript)) {
    const suggest = spawnSync(
      process.execPath,
      [suggestScript, '--quiet', rel],
      { cwd: REPO_ROOT, encoding: 'utf8', timeout: 10_000 },
    );
    const hints = (suggest.stdout ?? '').trim();
    if (hints) process.stderr.write(`${hints}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
