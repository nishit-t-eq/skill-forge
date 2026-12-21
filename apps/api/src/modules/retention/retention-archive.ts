import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rename, rm, stat, statfs, type FileHandle } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { constants, createGzip, type Gzip } from 'node:zlib';
import { clock } from '../../common/clock';

/**
 * Purge archives (ADR-022): `<FILE_STORAGE_DIR>/retention-archives/<company id>/<name>.jsonl.gz` with a
 * `<name>.manifest.json` next to it. They live in the files folder so the normal backup takes them, but
 * they are not assets: the asset library and the storage quota never see them.
 */
export const ARCHIVE_AREA = 'retention-archives';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const NAME = /^[0-9]{8}-[0-9]{6}-[a-z_]+-before-[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9a-f]{8}\.jsonl\.gz$/;
const KEY = new RegExp(`^${ARCHIVE_AREA}/${UUID}/([^/]+)$`);

export interface ArchiveManifest {
  manifest: 'skillforge.retention.archive';
  version: 1;
  jobId: string;
  companyId: string;
  dataClass: string;
  table: string;
  cutoffDate: string;
  format: 'jsonl.gz';
  file: string;
  rows: number;
  bytes: number;
  sha256: string;
  /** False when the purge stopped part way: the file holds every row deleted before it stopped. */
  complete: boolean;
  createdAt: string;
}

export interface FinishedArchive {
  key: string;
  fileName: string;
  sha256: string;
  bytes: number;
  rows: number;
}

/** Writes one archive. Every batch is on disk (flushed and synced) before its rows are deleted. */
export class ArchiveWriter {
  private readonly gzip: Gzip;
  private readonly hash = createHash('sha256');
  private bytes = 0;
  private rows = 0;
  private pending: Promise<void> = Promise.resolve();
  private failure: unknown = null;

  private constructor(
    private readonly root: string,
    private readonly fh: FileHandle,
    readonly key: string,
    readonly fileName: string,
    private readonly partPath: string,
  ) {
    this.gzip = createGzip({ level: 6 });
    this.gzip.on('data', (chunk: Buffer) => {
      this.hash.update(chunk);
      this.bytes += chunk.length;
      this.pending = this.pending.then(() => this.fh.write(chunk).then(() => undefined)).catch((err: unknown) => {
        this.failure ??= err;
      });
    });
  }

  static async create(root: string, companyId: string, jobId: string, dataClass: string, cutoffDate: string, now = clock.now()): Promise<ArchiveWriter> {
    const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const fileName = `${stamp}-${dataClass}-before-${cutoffDate}-${jobId.slice(0, 8)}.jsonl.gz`;
    if (!NAME.test(fileName)) throw new Error('Invalid archive name');
    const key = `${ARCHIVE_AREA}/${companyId}/${fileName}`;
    const path = archivePath(root, key);
    await mkdir(join(path, '..'), { recursive: true, mode: 0o750 });
    // Written under a .part name; renamed when finished, so a half-written file is easy to recognise.
    const partPath = `${path}.part`;
    const fh = await open(partPath, 'wx', 0o640);
    return new ArchiveWriter(resolve(root), fh, key, fileName, partPath);
  }

  /** Adds rows and waits until they are on disk. */
  async write(rows: Record<string, unknown>[]): Promise<void> {
    if (rows.length === 0) return;
    for (const row of rows) this.gzip.write(`${JSON.stringify(row)}\n`);
    this.rows += rows.length;
    await new Promise<void>((done) => this.gzip.flush(constants.Z_SYNC_FLUSH, () => done()));
    // Let the flushed output reach the 'data' handler before waiting for the disk writes.
    await new Promise((r) => setImmediate(r));
    await this.pending;
    if (this.failure) throw this.failure;
    await this.fh.sync();
  }

  /** Ends the gzip stream, writes the manifest and returns the file's details. */
  async finish(meta: Omit<ArchiveManifest, 'manifest' | 'version' | 'file' | 'rows' | 'bytes' | 'sha256' | 'format' | 'createdAt'>): Promise<FinishedArchive> {
    await new Promise<void>((done, fail) => {
      this.gzip.once('end', () => done());
      this.gzip.once('error', fail);
      this.gzip.end();
      this.gzip.resume();
    });
    await this.pending;
    if (this.failure) throw this.failure;
    await this.fh.sync();
    await this.fh.close();
    const finalPath = archivePath(this.root, this.key);
    await rename(this.partPath, finalPath);
    const sha256 = this.hash.digest('hex');
    const manifest: ArchiveManifest = {
      manifest: 'skillforge.retention.archive',
      version: 1,
      format: 'jsonl.gz',
      file: this.fileName,
      rows: this.rows,
      bytes: this.bytes,
      sha256,
      createdAt: clock.now().toISOString(),
      ...meta,
    };
    const mh = await open(finalPath.replace(/\.jsonl\.gz$/, '.manifest.json'), 'w', 0o640);
    try {
      await mh.writeFile(`${JSON.stringify(manifest, null, 2)}\n`);
      await mh.sync();
    } finally {
      await mh.close();
    }
    return { key: this.key, fileName: this.fileName, sha256, bytes: this.bytes, rows: this.rows };
  }

  /** Throws the file away (nothing was deleted). */
  async discard(): Promise<void> {
    this.gzip.destroy();
    await this.fh.close().catch(() => undefined);
    await rm(this.partPath, { force: true });
  }
}

/** Absolute path of an archive key, refusing anything outside the archive area. */
export function archivePath(root: string, key: string): string {
  const base = resolve(root);
  const m = KEY.exec(key);
  if (!m?.[1] || !NAME.test(m[1])) throw new Error('Invalid archive key');
  const path = resolve(base, key);
  if (!path.startsWith(base + sep)) throw new Error('Invalid archive key');
  return path;
}

export async function openArchive(root: string, key: string): Promise<{ stream: Readable; size: number }> {
  const path = archivePath(root, key);
  const s = await stat(path);
  return { stream: createReadStream(path), size: s.size };
}

/** Bytes free on the volume of the files folder. */
export async function freeBytes(root: string): Promise<number> {
  await mkdir(root, { recursive: true, mode: 0o750 });
  const s = await statfs(root);
  return Number(s.bavail) * Number(s.bsize);
}
