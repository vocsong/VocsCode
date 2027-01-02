import { join } from 'node:path';
import { computeRouteAccount } from '../shared/compute-host-id';
import type { ComputeEndpoint } from './bot-compute-direct-ports';
import { grantKey } from './bot-compute-login';
import type { RemoteHost } from './remote/host';
import { SecretStore } from './secrets';

type Link = { pin: string; device: string; incoming: boolean };
export type FallbackSettings = { device: string; links: Link[] };
export async function openFallback(profile: string, host: RemoteHost, open: (url: string) => Promise<void>,
  endpoint: ComputeEndpoint, settings: () => FallbackSettings | undefined, save: (value?: FallbackSettings) => void,
  pins: (bot?: string) => { pin: string; incoming: boolean; label: string }[]) {
  const store = new SecretStore(join(profile, 'bot-compute', 'login'), undefined, { keychainOnly: [grantKey] });
  await store.load();
  let devices: { device: string; label: string }[] = [];
  const routes = new Map<string, ReturnType<RemoteHost['computeRoute']>>();
  let active = false;
  let closed = false;
  function stop() {
    active = false;
    devices = [];
    for (const route of routes.values()) route.close();
    routes.clear();
  }
  const login = () => host.computeAuthorization(store, stop);
  const enabled = () => !closed && active && !!settings()?.device && settings()?.device === host.computeDevice();
  function options(bot: string) {
    return pins(bot).flatMap(({ pin, incoming, label }) => devices.map(({ device, label: name }) => ({
      id: `${incoming ? 'in' : 'out'}:${pin}:${device}`, label: `${label} ↔ ${name} (${device.slice(-11)})`, pin, device, incoming,
    })));
  }
  function arm(link: Link) {
    const { pin, device, incoming } = link;
    const live = () => enabled() && (!incoming || endpoint.enabled()) && pins().some(p => p.pin === pin && p.incoming === incoming) &&
      !!settings()?.links.some(l => l.pin === pin && l.device === device && l.incoming === incoming);
    if (!live() || !devices.some(d => d.device === device)) return;
    const route = host.computeRoute(device, live);
    routes.set(pin, route);
    // Fallback never opens a new trust relationship. Require the exact independently paired key.
    if (incoming) void route.listen({ ...endpoint, enabled: live, pairingOpen: () => false,
      paired: async peer => live() && peer === pin && await endpoint.paired(peer),
    }).catch(() => route.close());
  }
  async function enable(consent: boolean) {
    const device = host.computeDevice();
    if (!device || closed || !store.secureStorageAvailable) throw Error('Enrollment unavailable');
    const auth = login();
    auth.thumbprint();
    if (consent) { save(); await auth.consent(open); }
    else {
      if (settings()?.device !== device || !store.has(grantKey)) return;
      await auth.resume();
    }
    const list = await host.listDevices();
    if (closed || device !== host.computeDevice() || auth !== login() || !store.has(grantKey)) throw Error('Enrollment changed');
    devices = list.filter(p => p.kind === 'host' && computeRouteAccount(device, p.deviceId)).map(p => ({ device: p.deviceId, label: p.name }));
    if (consent) save({ device, links: [] });
    active = true;
    settings()?.links.forEach(arm);
  }
  return {
    resume: () => enable(false),
    async toggle(value: boolean) {
      if (value) return enable(true);
      stop(); save(); await login().revoke();
    },
    select(bot: string, id: string) {
      const match = options(bot).find(m => m.id === id);
      const current = settings();
      if (!enabled() || !match || !current) throw Error('Unknown fallback peer');
      const { pin, device, incoming } = match;
      const links = current.links.filter(l => l.device !== device && l.pin !== pin);
      for (const l of current.links) if (!links.includes(l)) { routes.get(l.pin)?.close(); routes.delete(l.pin); }
      const link = { pin, device, incoming };
      save({ ...current, links: [...links, link] }); arm(link);
    },
    remove(pin: string) {
      routes.get(pin)?.close(); routes.delete(pin);
      const current = settings();
      if (current) save({ ...current, links: current.links.filter(l => l.pin !== pin) });
    },
    view(bot: string) {
      let thumbprint: string | undefined;
      try { if (host.computeDevice() && store.secureStorageAvailable) thumbprint = login().thumbprint(); } catch { thumbprint = undefined; }
      return { relayAvailable: !!thumbprint, relayThumbprint: thumbprint, relay: enabled(),
        relayPeers: enabled() ? options(bot).map(({ id, label, pin }) => ({ id, label: routes.has(pin) && settings()?.links.some(l => l.pin === pin && id.endsWith(`:${l.device}`)) ? `${label} · selected` : label })) : [] };
    },
    available: (pin: string) => enabled() && routes.has(pin),
    async dial(pin: string) {
      const route = routes.get(pin);
      if (!enabled() || !route) throw Error('Relay unavailable');
      return route.dial();
    },
    close() { closed = true; stop(); login().close(); },
  };
}
