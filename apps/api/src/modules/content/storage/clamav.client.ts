import { createReadStream } from 'node:fs';
import { connect, type Socket } from 'node:net';
import type { Readable } from 'node:stream';

/** Result of one clamd scan. */
export type ScanResult = { clean: true } | { clean: false; signature: string };

/** The scanner could not give an answer (not reachable, too slow, or it reported an error). */
export class ScannerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScannerUnavailableError';
  }
}

export interface ClamavOptions {
  host: string;
  port: number;
  /** For the whole scan: connecting, sending the file and waiting for the reply. */
  timeoutMs: number;
}

/** clamd's own limit is StreamMaxLength; chunks stay well under it. */
const CHUNK_BYTES = 64 * 1024;
/** A reply is one short line; anything longer is not clamd. */
const MAX_REPLY_BYTES = 4096;

/** Reads one clamd reply line: "stream: OK", "stream: <name> FOUND" or "... ERROR". */
export function parseReply(reply: string): ScanResult {
  const line = reply.replace(/\0/g, '').trim();
  if (/^(stream: )?OK$/.test(line)) return { clean: true };
  const found = /^(?:stream: )?(.+) FOUND$/.exec(line);
  if (found) return { clean: false, signature: found[1]!.trim().slice(0, 200) };
  throw new ScannerUnavailableError(`virus scanner replied: ${line.slice(0, 200) || '(nothing)'}`);
}

/**
 * Talks to a ClamAV daemon (clamd) over TCP with the INSTREAM command (TD-WR1, ADR-029): the file is
 * sent in chunks, each with a 4-byte big-endian length, then a zero length ends the stream.
 * No new dependency: Node's net module only.
 */
export class ClamavClient {
  constructor(private readonly options: ClamavOptions) {}

  /** Scans a file on disk. Throws ScannerUnavailableError when there is no clear answer. */
  scanFile(path: string): Promise<ScanResult> {
    return this.scanStream(createReadStream(path, { highWaterMark: CHUNK_BYTES }));
  }

  /** Scans a stream. The caller keeps it bounded (upload size limits). */
  scanStream(input: Readable): Promise<ScanResult> {
    return this.exchange((socket, fail) => {
      socket.write('zINSTREAM\0');
      input.on('error', (err) => fail(`could not read the file: ${err.message}`));
      input.on('data', (chunk: Buffer | string) => {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        for (let at = 0; at < buf.length; at += CHUNK_BYTES) {
          const part = buf.subarray(at, at + CHUNK_BYTES);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(part.length, 0);
          if (!socket.write(Buffer.concat([len, part]))) {
            input.pause();
            socket.once('drain', () => input.resume());
          }
        }
      });
      input.on('end', () => socket.write(Buffer.alloc(4)));
      return () => input.destroy();
    }).then(parseReply);
  }

  /** True when clamd answers PING with PONG in time. */
  async ping(): Promise<boolean> {
    try {
      const reply = await this.exchange((socket) => {
        socket.write('zPING\0');
        return () => undefined;
      });
      return reply.replace(/\0/g, '').trim() === 'PONG';
    } catch {
      return false;
    }
  }

  /** Opens a connection, lets `send` write, and resolves with clamd's reply (it closes after one). */
  private exchange(send: (socket: Socket, fail: (why: string) => void) => () => void): Promise<string> {
    const { host, port, timeoutMs } = this.options;
    return new Promise<string>((resolve, reject) => {
      let done = false;
      let cleanup: () => void = () => undefined;
      const chunks: Buffer[] = [];
      let size = 0;
      const socket = connect({ host, port });
      const finish = (err: Error | null, reply?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        cleanup();
        socket.destroy();
        if (err) reject(err);
        else resolve(reply!);
      };
      const fail = (why: string) => finish(new ScannerUnavailableError(why));
      const timer = setTimeout(() => fail(`virus scanner did not answer within ${timeoutMs} ms`), timeoutMs);
      socket.on('connect', () => {
        cleanup = send(socket, fail);
      });
      socket.on('data', (d: Buffer) => {
        chunks.push(d);
        size += d.length;
        const text = Buffer.concat(chunks).toString('utf8');
        if (text.includes('\0') || text.includes('\n')) finish(null, text);
        else if (size > MAX_REPLY_BYTES) fail('virus scanner sent an unexpected reply');
      });
      socket.on('end', () => {
        if (size > 0) finish(null, Buffer.concat(chunks).toString('utf8'));
        else fail('virus scanner closed the connection without an answer');
      });
      socket.on('error', (err: NodeJS.ErrnoException) => fail(`virus scanner not reachable at ${host}:${port} (${err.code ?? err.message})`));
      socket.on('close', () => fail('virus scanner closed the connection without an answer'));
    });
  }
}

/** Injection token: a ClamavClient when CLAMAV_HOST is set, otherwise null (no scanning, as before). */
export const VIRUS_SCANNER = Symbol('VIRUS_SCANNER');
export type VirusScanner = Pick<ClamavClient, 'scanFile' | 'ping'>;

export function virusScannerFor(config: { CLAMAV_HOST?: string; CLAMAV_PORT: number; CLAMAV_TIMEOUT_MS: number }): VirusScanner | null {
  return config.CLAMAV_HOST ? new ClamavClient({ host: config.CLAMAV_HOST, port: config.CLAMAV_PORT, timeoutMs: config.CLAMAV_TIMEOUT_MS }) : null;
}
