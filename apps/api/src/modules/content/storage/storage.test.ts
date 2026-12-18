import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { docx, mp4, pdf, png, zip } from '../../../test/fixtures/files';
import { isDocx, mp4DurationSeconds, pdfPageCount, sniffKind } from './file-sniff';
import { FileTooLargeError } from './file-storage';
import { LocalDiskStorage, STORAGE_KEY_PATTERN } from './local-disk.storage';

const TENANT = '0190f5c2-7d7a-7c3e-8a4b-1234567890ab';

describe('file type detection', () => {
  it('recognises real files by their bytes', () => {
    expect(sniffKind(pdf(), 'x.bin')).toBe('PDF');
    expect(sniffKind(mp4(), 'clip.mov')).toBe('MP4');
    expect(sniffKind(png(), 'a.png')).toBe('PNG');
    expect(sniffKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]), 'a.jpg')).toBe('JPEG');
    expect(sniffKind(docx(), 'a.docx')).toBe('ZIP');
    expect(sniffKind(Buffer.from('# Title\n\nSome *text* — ünïcode', 'utf8'), 'notes.md')).toBe('MARKDOWN');
  });

  it('refuses disguised and unsupported files', () => {
    expect(sniffKind(Buffer.from('<svg onload="alert(1)"/>'), 'evil.pdf')).toBeNull();
    expect(sniffKind(Buffer.from('<html><script>x</script>'), 'page.md.html')).toBeNull();
    expect(sniffKind(Buffer.from('MZ\x90\x00binary', 'latin1'), 'setup.md')).toBeNull(); // has NUL byte
    expect(sniffKind(Buffer.from('plain text'), 'notes.txt')).toBeNull(); // Markdown needs .md
    expect(sniffKind(mp4(10, 'qt  '), 'clip.mp4')).toBeNull(); // QuickTime, not MP4
  });

  describe('with files on disk', () => {
    let dir: string;
    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'sf-sniff-'));
    });
    afterAll(() => rm(dir, { recursive: true, force: true }));
    const put = async (name: string, data: Buffer) => {
      const p = join(dir, name);
      await writeFile(p, data);
      return p;
    };

    it('tells Word documents from other ZIP files', async () => {
      expect(await isDocx(await put('a.docx', docx()))).toBe(true);
      expect(await isDocx(await put('b.zip', zip({ 'readme.txt': 'hi' })))).toBe(false);
      expect(await isDocx(await put('c.docx', Buffer.from('PK\x03\x04broken', 'latin1')))).toBe(false);
    });

    it('reads video duration and PDF page count', async () => {
      expect(await mp4DurationSeconds(await put('v.mp4', mp4(185)))).toBe(185);
      expect(await mp4DurationSeconds(await put('bad.mp4', Buffer.from('nothing here')))).toBeNull();
      expect(await pdfPageCount(await put('p.pdf', pdf(4)))).toBe(4);
    });

    it('counts PDF pages the same whatever size of piece the file is read in', async () => {
      const path = await put('pieces.pdf', pdf(9));
      for (const chunk of [7, 31, 100, 4096]) expect(await pdfPageCount(path, chunk)).toBe(9);
    });

    it('treats a video with a broken header box as length unknown instead of failing the upload', async () => {
      const box = (type: string, body: Buffer) => {
        const head = Buffer.alloc(8);
        head.writeUInt32BE(8 + body.length, 0);
        head.write(type, 4, 'latin1');
        return Buffer.concat([head, body]);
      };
      const shortMvhd = box('mvhd', Buffer.alloc(8)); // too short to hold a timescale and duration
      const file = Buffer.concat([box('ftyp', Buffer.from('isom\0\0\0\0', 'latin1')), box('moov', shortMvhd)]);
      expect(await mp4DurationSeconds(await put('short.mp4', file))).toBeNull();
    });
  });
});

describe('LocalDiskStorage', () => {
  let root: string;
  let storage: LocalDiskStorage;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'sf-store-'));
    storage = new LocalDiskStorage(root);
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it('reports the free space of the volume, and removing a missing file is not an error', async () => {
    const free = await storage.freeBytes();
    expect(Number.isSafeInteger(free)).toBe(true);
    expect(free).toBeGreaterThan(0);
    await expect(storage.remove(`tenants/${TENANT}/assets/2026/01/${TENANT}`)).resolves.toBeUndefined();
  });

  it('receives, hashes, commits under a generated key and reads ranges back', async () => {
    const data = Buffer.from('0123456789abcdef');
    const temp = await storage.receive(Readable.from([data.subarray(0, 5), data.subarray(5)]), 1000);
    expect(temp.size).toBe(16);
    expect(temp.sha256).toBe(createHash('sha256').update(data).digest('hex'));
    expect(temp.head.toString()).toBe('0123456789abcdef');
    const key = await storage.commit(temp, TENANT);
    expect(key).toMatch(STORAGE_KEY_PATTERN);
    expect(key.startsWith(`tenants/${TENANT}/assets/`)).toBe(true);
    expect(await storage.size(key)).toBe(16);
    const chunks: Buffer[] = [];
    for await (const c of await storage.openRead(key, { start: 2, end: 5 })) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('2345');
    expect(await readFile(storage.localPath(key), 'utf8')).toBe('0123456789abcdef');
    await storage.remove(key);
    await expect(storage.size(key)).rejects.toThrow();
  });

  it('stops at the size limit and leaves no temporary file behind', async () => {
    await expect(storage.receive(Readable.from([Buffer.alloc(600), Buffer.alloc(600)]), 1000)).rejects.toBeInstanceOf(FileTooLargeError);
    expect(await storage.cleanTemp(0)).toBe(0);
  });

  it('refuses keys it did not generate', async () => {
    for (const key of ['../etc/passwd', `tenants/${TENANT}/assets/2026/12/../../../../x`, '/etc/passwd', `tenants/${TENANT}/other/2026/12/${TENANT}`]) {
      await expect(storage.openRead(key)).rejects.toThrow('Invalid storage key');
    }
  });

  it('cleans temporary files older than the limit', async () => {
    const temp = await storage.receive(Readable.from([Buffer.from('abandoned')]), 100);
    await utimes(temp.path, new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
    expect(await storage.cleanTemp(86_400_000)).toBe(1);
  });
});
