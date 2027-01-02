import { WebSocket } from 'ws';
import type { ComputeWire } from '../shared/bot-compute-wire';

/** Dedicated binary carrier only. Call at socket creation, before accepting any traffic. */
export function computeSocket(socket: WebSocket): ComputeWire {
  let receive: ((data: unknown) => void) | undefined;
  let disconnected: (() => void) | undefined;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    socket.off('message', message);
    socket.terminate();
    disconnected?.();
  }
  function message(data: unknown, binary: boolean) {
    if (!binary || !receive) return close();
    receive(data);
  }
  socket.on('error', close).once('close', close).on('message', message);
  return {
    get bufferedAmount() { return socket.bufferedAmount; },
    send(bytes) {
      if (closed || socket.readyState !== WebSocket.OPEN) throw new Error('Compute socket unavailable');
      socket.send(bytes, { binary: true }, error => { if (error) close(); });
    },
    listen(onData, onClose) {
      if (closed) return onClose();
      if (receive) throw new Error('Compute socket already bound');
      receive = onData;
      disconnected = onClose;
    },
    close,
  };
}
