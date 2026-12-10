// TCP connections from the Worker (Cloudflare's socket API), as the byte
// streams imap.ts and smtp.ts read and write.

import { connect } from 'cloudflare:sockets';
import type { Stream } from './imap';

function wrap(socket: Socket): Stream & { release(): void } {
  const reader = socket.readable.getReader();
  const writer = socket.writable.getWriter();
  return {
    async read() {
      const { value, done } = await reader.read();
      return done ? undefined : (value as Uint8Array);
    },
    async write(bytes) {
      await writer.write(bytes);
    },
    close() {
      socket.close().catch(() => {});
    },
    release() {
      reader.releaseLock();
      writer.releaseLock();
    },
  };
}

/** A connection that is TLS from the start, as IMAP on 993. */
export function tls(hostname: string, port: number): Stream {
  return wrap(connect({ hostname, port }, { secureTransport: 'on', allowHalfOpen: false }));
}

/** A plain connection that turns into TLS on `upgrade()`, as SMTP on 587 after STARTTLS. */
export function startTls(hostname: string, port: number): { stream: Stream; upgrade(): Stream } {
  const socket = connect({ hostname, port }, { secureTransport: 'starttls', allowHalfOpen: false });
  const plain = wrap(socket);
  return {
    stream: plain,
    upgrade() {
      plain.release();
      return wrap(socket.startTls({ expectedServerHostname: hostname }));
    },
  };
}
