import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir, readdir, rename, rm, stat, statfs, unlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { v4 as uuidv4 } from 'uuid';
import { type ByteRange, type FileStorage, FileTooLargeError, type TempFile } from './file-storage';
import { clock } from '../../../common/clock';

const HEAD_BYTES = 4096;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Keys are generated here only; anything else is refused before touching the disk. */
export const STORAGE_KEY_PATTERN = new RegExp(`^tenants/${UUID}/assets/\\d{4}/\\d{2}/${UUID}$`);

/** Files on the server disk under FILE_STORAGE_DIR (ADR-011). Same folder with and without Docker. */
export class LocalDiskStorage implements FileStorage {
  private readonly root: string;
  private readonly tmp: string;

  constructor(root: string) {
    this.root = resolve(root);
    this.tmp = join(this.root, '.tmp');
  }

  async receive(source: Readable, maxBytes: number): Promise<TempFile> {
    await mkdir(this.tmp, { recursive: true, mode: 0o750 });
    const path = join(this.tmp, uuidv4());
    const hash = createHash('sha256');
    const headParts: Buffer[] = [];
    let headLen = 0;
    let size = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        size += chunk.length;
        if (size > maxBytes) {
          done(new FileTooLargeError(`File is larger than ${maxBytes} bytes`));
          return;
        }
        hash.update(chunk);
        if (headLen < HEAD_BYTES) {
          const part = chunk.subarray(0, HEAD_BYTES - headLen);
          headParts.push(part);
          headLen += part.length;
        }
        done(null, chunk);
      },
    });
    try {
      await pipeline(source, meter, createWriteStream(path, { flags: 'wx', mode: 0o640 }));
    } catch (err) {
      await rm(path, { force: true });
      // Keep reading the rest of the upload so the client receives our response.
      source.resume();
      throw err;
    }
    return { path, size, sha256: hash.digest('hex'), head: Buffer.concat(headParts) };
  }

  async commit(temp: TempFile, tenantId: string): Promise<string> {
    const now = clock.now();
    const key = `tenants/${tenantId}/assets/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${uuidv4()}`;
    const target = this.resolveKey(key);
    await mkdir(join(target, '..'), { recursive: true, mode: 0o750 });
    await rename(temp.path, target);
    return key;
  }

  async discard(temp: TempFile): Promise<void> {
    await rm(temp.path, { force: true });
  }

  async openRead(key: string, range?: ByteRange): Promise<Readable> {
    const path = this.resolveKey(key);
    await access(path, constants.R_OK);
    return createReadStream(path, range ? { start: range.start, end: range.end } : {});
  }

  async size(key: string): Promise<number> {
    return (await stat(this.resolveKey(key))).size;
  }

  async remove(key: string): Promise<void> {
    await unlink(this.resolveKey(key)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
  }

  localPath(keyOrTemp: string | TempFile): string {
    return typeof keyOrTemp === 'string' ? this.resolveKey(keyOrTemp) : keyOrTemp.path;
  }

  async healthy(): Promise<boolean> {
    try {
      await mkdir(this.root, { recursive: true, mode: 0o750 });
      await access(this.root, constants.W_OK | constants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  async freeBytes(): Promise<number> {
    await mkdir(this.root, { recursive: true, mode: 0o750 });
    const s = await statfs(this.root);
    return Number(s.bavail) * Number(s.bsize);
  }

  async cleanTemp(maxAgeMs: number): Promise<number> {
    let removed = 0;
    const names = await readdir(this.tmp).catch(() => [] as string[]);
    const cutoff = Date.now() - maxAgeMs;
    for (const name of names) {
      const p = join(this.tmp, name);
      const s = await stat(p).catch(() => null);
      if (s && s.mtimeMs < cutoff) {
        await rm(p, { force: true });
        removed++;
      }
    }
    return removed;
  }

  private resolveKey(key: string): string {
    if (!STORAGE_KEY_PATTERN.test(key)) throw new Error('Invalid storage key');
    const path = resolve(this.root, key);
    if (!path.startsWith(this.root + sep)) throw new Error('Invalid storage key');
    return path;
  }
}
