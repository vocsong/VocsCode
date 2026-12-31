import { fileURLToPath } from 'node:url';
import { expandTilde, userHome } from '../harness-homes';

/** As Pi reads a path before it opens it. Throws where Pi does. */
export function piPath(value: string, env: NodeJS.ProcessEnv = process.env): string {
  const plain = value.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ').replace(/^@/, '');
  if (plain.startsWith('file://')) return fileURLToPath(plain);
  const [, drive, rest = ''] = process.platform === 'win32' && !plain.includes('\\') && /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(plain) || [];
  return drive ? `${drive}:/${rest}` : expandTilde(plain, userHome(env));
}
