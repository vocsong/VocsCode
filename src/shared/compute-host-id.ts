/** Routing hint only. Admission separately verifies both route MACs and the live enrollments. */
export function computeAccountHint(id: string) {
  if (typeof id !== 'string' || id.length !== 122 || !id.startsWith('h_')) return null;
  const parts = id.slice(2).split('.');
  if (parts.length !== 3) return null;
  const lengths = [48, 32, 8];
  const decode = (part: string) => {
    if (!/^[\w-]+$/.test(part)) return '';
    const bytes = atob(part.replaceAll('-', '+').replaceAll('_', '/'));
    return btoa(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') === part ? bytes : '';
  };
  try {
    const fields = parts.map(decode);
    const account = fields[0] ?? '';
    if (fields.some((value, i) => value.length !== lengths[i]) || !account.startsWith('vocs:') || decode(account.slice(5)).length !== 32) return null;
    return account;
  } catch { return null; }
}
export function computeRouteAccount(host: string, target: string) {
  const account = computeAccountHint(host);
  return host !== target && account && account === computeAccountHint(target) ? account : null;
}
