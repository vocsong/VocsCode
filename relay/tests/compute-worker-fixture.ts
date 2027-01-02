// Local workerd entry only. Simulate the two private landing bindings, not host credentials.
import relay, { Hub as RealHub, type Env } from '../../relay/src/worker';
import { INTERNAL_ACCOUNT_ID_HEADER, verifyAccountAssertion } from '../../relay/src/account';
import { computeBinding, type ComputeLeases } from '../../relay/src/compute-registry';
export { EnrollmentDirectory } from '../../relay/src/worker';

export class Hub extends RealHub {
  private readonly issued = new Map<string, { account: string; path: string; binding: string; until: number }>();
  constructor(state: DurableObjectState, env: Env) {
    super(state, { ...env, COMPUTE_LEASES: { renew: (path, lease) => this.renew(path, lease) } });
  }
  private async binding(account: string, path: string) {
    const device = path.split('/')[3]!;
    const response = await super.fetch(new Request('https://hub/__internal/compute/lookup', {
      method: 'POST', headers: { [INTERNAL_ACCOUNT_ID_HEADER]: account }, body: device,
    }));
    const entry = await response.json<{ generation: string; x: string; y: string } | null>();
    return entry && computeBinding(account, device, entry);
  }
  private async renew(path: string, lease: string) {
    const grant = this.issued.get(lease);
    if (!grant || grant.path !== path || grant.until <= Date.now() || grant.binding !== await this.binding(grant.account, path)) return null;
    return grant;
  }
  override async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/v1/compute/')) return super.fetch(request);
    const account = request.headers.get(INTERNAL_ACCOUNT_ID_HEADER)!;
    const binding = await this.binding(account, path);
    if (!binding || binding !== request.headers.get('x-vocs-compute-binding')) return new Response(null, { status: 403 });
    const headers = new Headers(request.headers);
    this.issued.set(headers.get('x-vocs-compute-lease')!, { account, binding, path, until: Number(headers.get('x-vocs-compute-until')) });
    return super.fetch(new Request(request, { headers }));
  }
}
const leases: ComputeLeases = { async renew() { return null; } };
export default {
  async fetch(request: Request<unknown, IncomingRequestCfProperties>, env: Env, ctx: ExecutionContext) {
    if (!new URL(request.url).pathname.startsWith('/v1/compute/')) return relay.fetch!(request, env, ctx);
    const account = await verifyAccountAssertion(request, env.ACCOUNT_ASSERTION_SECRET);
    if (!account) return new Response(null, { status: 401 });
    const device = new URL(request.url).pathname.split('/')[3]!;
    const response = await env.HUB.get(env.HUB.idFromName(account)).fetch('https://hub/__internal/compute/lookup', {
      method: 'POST', headers: { [INTERNAL_ACCOUNT_ID_HEADER]: account }, body: device,
    });
    const entry = await response.json<{ generation: string; x: string; y: string } | null>();
    if (!entry) return new Response(null, { status: 403 });
    const headers = new Headers(request.headers);
    headers.set('x-vocs-compute-until', String(Date.now() + (headers.has('x-test-short') ? 4000 : 60000)));
    headers.set('x-vocs-compute-lease', btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replaceAll('+', '-').replaceAll('/', '_').slice(0, 43));
    headers.set('x-vocs-compute-binding', await computeBinding(account, device, entry));
    return relay.fetch!(new Request(request, { headers }), { ...env, COMPUTE_LEASES: leases }, ctx);
  },
};
