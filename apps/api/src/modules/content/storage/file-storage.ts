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
}

export const FILE_STORAGE = Symbol('FILE_STORAGE');

export class FileTooLargeError extends Error {}
