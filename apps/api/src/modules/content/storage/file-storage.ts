import type { Readable } from 'node:stream';

/** A file received into temporary storage, not yet visible under a real key (ADR-011). */
export interface TempFile {
  path: string;
  size: number;
  sha256: string;
  /** First bytes, for type detection. */
  head: Buffer;
}

export interface ByteRange {
  start: number;
  end: number; // inclusive
}

/**
 * Where uploaded files live. One implementation today (server disk); an S3 implementation can be
 * added later without changing features (ADR-011).
 */
export interface FileStorage {
  /** Streams into a temporary file, hashing as it goes. Throws FileTooLargeError past `maxBytes`. */
  receive(source: Readable, maxBytes: number): Promise<TempFile>;
  /** Moves a received file to a new server-generated key and returns the key. */
  commit(temp: TempFile, tenantId: string): Promise<string>;
  discard(temp: TempFile): Promise<void>;
  openRead(key: string, range?: ByteRange): Promise<Readable>;
  size(key: string): Promise<number>;
  remove(key: string): Promise<void>;
  /** Local path of a received or committed file, for metadata readers. */
  localPath(keyOrTemp: string | TempFile): string;
  healthy(): Promise<boolean>;
  /** Bytes free for this process on the volume that holds the files. */
  freeBytes(): Promise<number>;
  /** Deletes temporary files older than `maxAgeMs`; returns how many. */
  cleanTemp(maxAgeMs: number): Promise<number>;
  /**
   * SCORM packages (ADR-026): the key of one unpacked file. Throws for an unsafe path (`..`, absolute,
   * control characters, too long), so a key can never point outside the package folder.
   */
  packageFileKey(tenantId: string, packageId: string, relPath: string): string;
  /** Streams one unpacked file into the package folder; throws FileTooLargeError past `maxBytes`. Returns bytes written. */
  writePackageFile(tenantId: string, packageId: string, relPath: string, source: Readable, maxBytes: number): Promise<number>;
  /** Removes a package's whole folder (missing is fine). */
  removePackage(tenantId: string, packageId: string): Promise<void>;
}

/**
 * A safe relative path inside a package: forward slashes, no empty, `.` or `..` segment, no drive letter,
 * no backslash or control character, at most 240 characters. Returns the path, or null when unsafe.
 */
export function safePackagePath(path: string): string | null {
  if (!path || path.length > 240) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\:*?"<>|]/.test(path)) return null;
  if (path.startsWith('/')) return null;
  const parts = path.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return path;
}

export const FILE_STORAGE = Symbol('FILE_STORAGE');

export class FileTooLargeError extends Error {}
