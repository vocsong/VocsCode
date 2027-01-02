import type { computeIngress } from './bot-compute-session';

/** Short-lived, non-hibernating exchange. Never register these sockets for Hub broadcast.
 * Returning 101 does not grant admission: both sides wait for the server's ready barrier. */
export function upgradeCompute(request: Request, ingress: ReturnType<typeof computeIngress>) {
  const pair = new WebSocketPair();
  const socket = pair[1];
  let receive: ((data: unknown) => void) | undefined;
  let disconnected: (() => void) | undefined;
  let closed = false;
  let sent = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    try { socket.close(1000); } catch { return disconnected?.(); }
    disconnected?.();
  };
  socket.accept();
  socket.addEventListener('message', event => receive ? receive(event.data) : close());
  socket.addEventListener('error', close);
  socket.addEventListener('close', close);
  const live = () => !closed && socket.readyState === WebSocket.OPEN;
  void ingress(request, {
    // workerd exposes no drain signal. Bound total outstanding bytes conservatively.
    get bufferedAmount() { return sent; },
    send(bytes) { sent += bytes.length; socket.send(bytes); },
    listen(data, end) { receive = data; disconnected = end; if (!live()) close(); },
    close,
  }, live).then(ok => {
    if (!ok || !live()) return close();
    socket.send('compute-ready-v1');
  }).catch(close);
  return new Response(null, { status: 101, webSocket: pair[0] });
}
