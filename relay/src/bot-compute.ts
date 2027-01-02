import { binaryFrame, sendFrame, type ComputeWire } from '../../src/shared/bot-compute-wire';

interface DesktopConnection extends ComputeWire {
  // Server-owned lookup bound to this authenticated socket, never a client hello.
  // Return null for expired/revoked sessions or an unverified account binding.
  current(): { accountId: string; deviceId: string; kind: string; optedIn: boolean } | null;
}

/** Integration supplies two dedicated sockets after device proof and account verification.
 * This only admits a route. Neither device ID is a paired compute identity. */
export function bridgeCompute(left: DesktopConnection, right: DesktopConnection): boolean {
  let closed = false;
  function stop() {
    if (closed) return;
    closed = true;
    try { left.close(); } finally { right.close(); }
  }

  try {
    const account = left.current()?.accountId;
    const a = left.current()?.deviceId;
    const b = right.current()?.deviceId;
    function allowed(socket: DesktopConnection, device: string | undefined) {
      const live = socket.current();
      return live?.kind === 'host' && live.optedIn === true && live.accountId === account && live.deviceId === device;
    }
    function valid() {
      return !closed && account?.trim() && a?.trim() && b?.trim() && a !== b && allowed(left, a) && allowed(right, b);
    }
    function forward(target: DesktopConnection, data: unknown) {
      try {
        const bytes = binaryFrame(data);
        if (bytes && valid()) return sendFrame(target, bytes);
      } catch { /* Never include session data or frame contents in diagnostics. */ }
      stop();
    }
    if (valid()) {
      left.listen(data => forward(right, data), stop);
      if (!closed) right.listen(data => forward(left, data), stop);
      return !closed;
    }
  } catch { /* Authority or socket unavailable. */ }
  stop();
  return false;
}
