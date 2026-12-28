import { PassThrough, pipeline, type Readable } from 'node:stream';
import yauzl from 'yauzl';
import { safePackagePath } from '../content/storage/file-storage';
import { ScormPackageError } from './manifest';

export interface ZipLimits {
  maxFiles: number;
  maxUnpackedBytes: number;
}

export interface ZipEntryInfo {
  path: string;
  size: number;
}

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

function open(path: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) =>
    // strictFileNames: a backslash is refused rather than turned into a folder separator.
    yauzl.open(path, { lazyEntries: true, autoClose: false, decodeStrings: true, validateEntrySizes: true, strictFileNames: true }, (err, zip) =>
      err || !zip ? reject(err ?? new Error('zip')) : resolve(zip),
    ),
  );
}

/**
 * Reads a ZIP's directory without unpacking anything (master spec 5.3 step 2) and refuses an unsafe
 * archive: paths with `..`, absolute paths, drive letters or backslashes (zip-slip), symbolic links,
 * encrypted entries, more than `maxFiles` files, or more than `maxUnpackedBytes` in total (zip bomb).
 * The sizes come from the directory; `extract` re-checks the real bytes while writing.
 */
export async function listZip(path: string, limits: ZipLimits): Promise<ZipEntryInfo[]> {
  let zip: yauzl.ZipFile;
  try {
    zip = await open(path);
  } catch {
    throw new ScormPackageError(['The file is not a ZIP archive that can be read. Export the package again and upload the .zip file.'], 'not_zip');
  }
  try {
    if (zip.entryCount > limits.maxFiles + 1000) throw tooMany(limits.maxFiles);
    const entries: ZipEntryInfo[] = [];
    const seen = new Set<string>();
    let total = 0;
    await new Promise<void>((resolve, reject) => {
      zip.on('entry', (entry: yauzl.Entry) => {
        try {
          const name = entry.fileName;
          const mode = (entry.externalFileAttributes >>> 16) & S_IFMT;
          if (mode === S_IFLNK) throw new ScormPackageError([`The ZIP contains a link (“${name}”). Links are not allowed in a package.`], 'symlink');
          if (entry.isEncrypted()) throw new ScormPackageError(['The ZIP is password protected. Upload it without a password.'], 'encrypted');
          if (!name.endsWith('/')) {
            const safe = safePackagePath(name);
            if (!safe) throw new ScormPackageError([`The ZIP contains a file with an unsafe name or path: “${name.slice(0, 120)}”.`], 'unsafe_path');
            const key = safe;
            if (seen.has(key)) throw new ScormPackageError([`The ZIP contains “${safe}” twice.`], 'duplicate_path');
            seen.add(key);
            total += entry.uncompressedSize;
            entries.push({ path: safe, size: entry.uncompressedSize });
            if (entries.length > limits.maxFiles) throw tooMany(limits.maxFiles);
            if (total > limits.maxUnpackedBytes) throw tooBig(limits.maxUnpackedBytes);
          } else if (!safePackagePath(name.slice(0, -1))) {
            throw new ScormPackageError([`The ZIP contains a folder with an unsafe name or path: “${name.slice(0, 120)}”.`], 'unsafe_path');
          }
          zip.readEntry();
        } catch (err) {
          reject(err);
        }
      });
      zip.on('end', () => resolve());
      zip.on('error', (err: Error) =>
        reject(
          /invalid (characters|relative path|absolute path)|backslash/i.test(err.message)
            ? new ScormPackageError(['The ZIP contains a file with an unsafe name or path.'], 'unsafe_path')
            : new ScormPackageError(['The ZIP archive is damaged and cannot be read.'], 'damaged_zip'),
        ),
      );
      zip.readEntry();
    });
    return entries;
  } finally {
    zip.close();
  }
}

/**
 * Unpacks every file, handing each to `write` as a stream that fails if the real size differs from
 * the directory (yauzl checks this). Stops at the first error. Total bytes are checked again.
 */
export async function extractZip(
  path: string,
  limits: ZipLimits,
  write: (entry: ZipEntryInfo, stream: Readable) => Promise<number>,
): Promise<{ files: number; bytes: number }> {
  const zip = await open(path);
  let files = 0;
  let bytes = 0;
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('entry', (entry: yauzl.Entry) => {
        if (entry.fileName.endsWith('/')) {
          zip.readEntry();
          return;
        }
        const safe = safePackagePath(entry.fileName);
        if (!safe) {
          reject(new ScormPackageError(['The ZIP contains a file with an unsafe name or path.'], 'unsafe_path'));
          return;
        }
        zip.openReadStream(entry, (err, source) => {
          if (err || !source) {
            reject(new ScormPackageError(['The ZIP archive is damaged and cannot be read.'], 'damaged_zip'));
            return;
          }
          // Unpacking starts at once, but `write` opens its file first. A damaged entry can fail in between, and an
          // 'error' event nobody listens to stops the process: listen now, `write` still gets the error when it reads.
          const stream = new PassThrough().on('error', () => undefined);
          pipeline(source, stream, () => undefined);
          write({ path: safe, size: entry.uncompressedSize }, stream).then(
            (n) => {
              files++;
              bytes += n;
              if (bytes > limits.maxUnpackedBytes) reject(tooBig(limits.maxUnpackedBytes));
              else zip.readEntry();
            },
            (e: unknown) => {
              stream.destroy();
              reject(e instanceof ScormPackageError ? e : new ScormPackageError(['The ZIP archive is damaged and cannot be read.'], 'damaged_zip'));
            },
          );
        });
      });
      zip.on('end', () => resolve());
      zip.on('error', () => reject(new ScormPackageError(['The ZIP archive is damaged and cannot be read.'], 'damaged_zip')));
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
  return { files, bytes };
}

/** Reads one small file from the ZIP into memory (the manifest). */
export async function readZipFile(path: string, name: string, maxBytes: number): Promise<Buffer | null> {
  const zip = await open(path);
  try {
    return await new Promise<Buffer | null>((resolve, reject) => {
      zip.on('entry', (entry: yauzl.Entry) => {
        if (entry.fileName !== name) {
          zip.readEntry();
          return;
        }
        if (entry.uncompressedSize > maxBytes) {
          resolve(Buffer.alloc(maxBytes + 1));
          return;
        }
        zip.openReadStream(entry, (err, stream) => {
          if (err || !stream) return reject(new ScormPackageError(['The ZIP archive is damaged and cannot be read.'], 'damaged_zip'));
          const parts: Buffer[] = [];
          let n = 0;
          stream.on('data', (c: Buffer) => {
            n += c.length;
            if (n > maxBytes) stream.destroy(new Error('too large'));
            else parts.push(c);
          });
          stream.on('end', () => resolve(Buffer.concat(parts)));
          stream.on('error', () => reject(new ScormPackageError(['The ZIP archive is damaged and cannot be read.'], 'damaged_zip')));
        });
      });
      zip.on('end', () => resolve(null));
      zip.on('error', () => reject(new ScormPackageError(['The ZIP archive is damaged and cannot be read.'], 'damaged_zip')));
      zip.readEntry();
    });
  } finally {
    zip.close();
  }
}

const mb = (b: number) => Math.round(b / (1024 * 1024));
const tooMany = (max: number) =>
  new ScormPackageError([`The package has more than ${max} files. Ask an administrator if a larger package is needed.`], 'too_many_files');
const tooBig = (max: number) =>
  new ScormPackageError([`The package unpacks to more than ${mb(max)} MB. Ask an administrator if a larger package is needed.`], 'too_large_unpacked');
