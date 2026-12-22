import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closedPort, EICAR, startFakeClamd } from '../../../test/fake-clamd';
import { ClamavClient, parseReply, ScannerUnavailableError, virusScannerFor } from './clamav.client';

describe('ClamAV client (INSTREAM, TD-WR1)', () => {
  let fake: Awaited<ReturnType<typeof startFakeClamd>>;
  let dir: string;
  const client = (timeoutMs = 2000, port = fake.port) => new ClamavClient({ host: '127.0.0.1', port, timeoutMs });

  beforeAll(async () => {
    fake = await startFakeClamd();
    dir = await mkdtemp(join(tmpdir(), 'sf-clamav-'));
  });
  afterAll(async () => {
    await fake.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('reads clamd replies', () => {
    expect(parseReply('stream: OK\0')).toEqual({ clean: true });
    expect(parseReply('stream: Win.Test.EICAR_HDB-1 FOUND\0')).toEqual({ clean: false, signature: 'Win.Test.EICAR_HDB-1' });
    expect(() => parseReply('INSTREAM size limit exceeded. ERROR\0')).toThrow(ScannerUnavailableError);
    expect(() => parseReply('')).toThrow(ScannerUnavailableError);
  });

  it('is off without a host', () => {
    expect(virusScannerFor({ CLAMAV_PORT: 3310, CLAMAV_TIMEOUT_MS: 15000 })).toBeNull();
    expect(virusScannerFor({ CLAMAV_HOST: 'clamav', CLAMAV_PORT: 3310, CLAMAV_TIMEOUT_MS: 15000 })).toBeInstanceOf(ClamavClient);
  });

  it('sends the whole file in length-prefixed chunks and reports a clean file', async () => {
    fake.state.mode = 'ok';
    const big = Buffer.alloc(200 * 1024 + 7, 'a');
    const path = join(dir, 'clean.pdf');
    await writeFile(path, big);
    expect(await client().scanFile(path)).toEqual({ clean: true });
    expect(fake.state.scans.at(-1)!.equals(big)).toBe(true);
    expect(await client().scanStream(Readable.from([Buffer.from('hello')]))).toEqual({ clean: true });
  });

  it('reports a virus with its signature name', async () => {
    fake.state.mode = 'ok';
    expect(await client().scanStream(Readable.from([Buffer.from(EICAR)]))).toEqual({ clean: false, signature: 'Win.Test.EICAR_HDB-1' });
    fake.state.mode = 'found';
    expect(await client().scanStream(Readable.from([Buffer.from('anything')]))).toMatchObject({ clean: false });
  });

  it('treats an error reply as no answer', async () => {
    fake.state.mode = 'error';
    await expect(client().scanStream(Readable.from([Buffer.from('x')]))).rejects.toThrow(/ERROR/);
    expect(await client().ping()).toBe(false);
  });

  it('gives up after the timeout', async () => {
    fake.state.mode = 'silent';
    const started = Date.now();
    await expect(client(300).scanStream(Readable.from([Buffer.from('x')]))).rejects.toThrow(/did not answer within 300 ms/);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await client(300).ping()).toBe(false);
  });

  it('reports a refused connection as unreachable', async () => {
    const port = await closedPort();
    const err = await client(2000, port).scanStream(Readable.from([Buffer.from('x')])).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ScannerUnavailableError);
    expect((err as Error).message).toMatch(/not reachable.*ECONNREFUSED/);
    expect(await client(2000, port).ping()).toBe(false);
  });

  it('answers PING', async () => {
    fake.state.mode = 'ok';
    expect(await client().ping()).toBe(true);
  });
});
