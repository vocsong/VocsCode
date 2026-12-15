import { copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function stage(dir, claude, agy) {
  await copyFile(new URL('./fake-cli.mjs', import.meta.url), path.join(dir, 'fake-cli.mjs'));
  const binaries = {};
  for (const [route, scenario] of [['claude', claude], ['agy', agy]]) {
    const windows = process.platform === 'win32';
    const binary = path.join(dir, `fake-${route}${windows ? '.cmd' : ''}`);
    const quote = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
    const command = windows
      ? `@"${process.execPath}" "%~dp0fake-cli.mjs" ${route} ${scenario} "%~dp0${route}.jsonl" %*\r\n`
      : `#!/bin/sh\nexec ${[process.execPath, path.join(dir, 'fake-cli.mjs'), route, scenario, path.join(dir, `${route}.jsonl`)].map(quote).join(' ')} "$@"\n`;
    await writeFile(binary, command, { mode: 0o700 });
    binaries[route] = binary;
  }
  return binaries;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [dir, claude, agy] = process.argv.slice(2);
  console.log(JSON.stringify(await stage(dir, claude, agy)));
}
