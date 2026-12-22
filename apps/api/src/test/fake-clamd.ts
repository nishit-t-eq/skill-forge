import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

export type FakeClamdMode = 'ok' | 'found' | 'error' | 'silent';

/**
 * The EICAR test text: harmless, but every virus scanner reports it. Put together at run time so this source
 * file itself is not reported by scanners on developers' computers.
 */
export const EICAR = ['X5O!P%@AP[4\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join('');

/**
 * A tiny stand-in for clamd in tests: speaks the INSTREAM and PING commands. In 'ok' mode it reports a
 * file that contains the EICAR text as found, like the real scanner, so one server covers both answers.
 */
export async function startFakeClamd(initial: FakeClamdMode = 'ok') {
  const state = { mode: initial, scans: [] as Buffer[] };
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let buf = Buffer.alloc(0);
    let command: string | null = null;
    const body: Buffer[] = [];
    socket.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      if (command === null) {
        const end = buf.indexOf(0);
        if (end < 0) return;
        command = buf.subarray(0, end).toString();
        buf = buf.subarray(end + 1);
        if (command === 'zPING') {
          if (state.mode !== 'silent') socket.end(state.mode === 'error' ? 'UNKNOWN COMMAND\0' : 'PONG\0');
          return;
        }
      }
      if (command !== 'zINSTREAM') return;
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (buf.length < 4 + len) return;
        if (len === 0) {
          const file = Buffer.concat(body);
          state.scans.push(file);
          if (state.mode === 'silent') return;
          if (state.mode === 'error') socket.end('INSTREAM size limit exceeded. ERROR\0');
          else if (state.mode === 'found' || file.includes(EICAR)) socket.end('stream: Win.Test.EICAR_HDB-1 FOUND\0');
          else socket.end('stream: OK\0');
          return;
        }
        body.push(buf.subarray(4, 4 + len));
        buf = buf.subarray(4 + len);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    state,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A port on this machine that nothing listens on (connection refused). */
export async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}
