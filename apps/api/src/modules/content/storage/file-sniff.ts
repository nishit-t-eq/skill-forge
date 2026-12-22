import { open } from 'node:fs/promises';
import type { AssetKind, SubmissionKind } from '@skillforge/shared';

/**
 * Decides a file's type from its bytes (spec 4.2). Names and browser-claimed types are never
 * trusted. Returns 'ZIP' for archives, which must then pass `isDocx`.
 */
const MP4_MOOV_READ_BYTES = 1024 * 1024;
const PDF_CHUNK_BYTES = 1024 * 1024;
const PDF_OVERLAP = 64;
const PAGE_OBJECT = /\/Type\s*\/Page(?![a-zA-Z])/g;

export function sniffKind(head: Buffer, filename: string): AssetKind | 'ZIP' | null {
  const starts = (sig: number[], offset = 0) => sig.every((b, i) => head[offset + i] === b);
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'PDF';
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'PNG';
  if (starts([0xff, 0xd8, 0xff])) return 'JPEG';
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'WEBP';
  if (head.length >= 12 && head.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = head.subarray(8, 12).toString('latin1');
    // MP4 family brands; QuickTime (.mov, 'qt  ') is not accepted.
    if (/^(isom|iso[2-9]|mp41|mp42|avc1|dash|M4V |MSNV)$/.test(brand)) return 'MP4';
    return null;
  }
  if (starts([0x50, 0x4b, 0x03, 0x04])) return 'ZIP';
  if (/\.md$|\.markdown$/i.test(filename) && looksLikeText(head)) return 'MARKDOWN';
  return null;
}

/** No NUL bytes and valid UTF-8 (a multi-byte character cut at the end of the sample is allowed). */
export function looksLikeText(buf: Buffer): boolean {
  if (buf.includes(0)) return false;
  return isUtf8Prefix(buf);
}

export function isUtf8Prefix(buf: Buffer): boolean {
  for (let cut = 0; cut <= 3 && cut < buf.length + 1; cut++) {
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, buf.length - cut));
      return true;
    } catch {
      /* try again without a possibly cut final character */
    }
  }
  return false;
}

/** Reads the names in a ZIP's central directory without extracting anything. */
export async function zipEntryNames(path: string, maxEntries = 5000): Promise<string[] | null> {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 65_557); // end record (22) + longest comment (65535)
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) return null;
    const count = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (count > maxEntries || cdOffset + cdSize > size || cdSize > 16 * 1024 * 1024) return null;
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    const names: string[] = [];
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) return null;
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      names.push(cd.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
      p += 46 + nameLen + extraLen + commentLen;
    }
    return names;
  } finally {
    await fh.close();
  }
}

/** A Word document is a ZIP with these two parts. */
export async function isDocx(path: string): Promise<boolean> {
  const names = await zipEntryNames(path);
  return !!names && names.includes('[Content_Types].xml') && names.includes('word/document.xml');
}

/** Duration of an MP4 in whole seconds, from the `moov/mvhd` box; null if it cannot be read. */
export async function mp4DurationSeconds(path: string): Promise<number | null> {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const header = Buffer.alloc(16);
    let pos = 0;
    // Walk top-level boxes to find 'moov' (it may be at the start or the end of the file).
    while (pos + 8 <= size) {
      await fh.read(header, 0, 16, pos);
      let boxSize = header.readUInt32BE(0);
      const type = header.subarray(4, 8).toString('latin1');
      let headerLen = 8;
      if (boxSize === 1) {
        boxSize = Number(header.readBigUInt64BE(8));
        headerLen = 16;
      } else if (boxSize === 0) {
        boxSize = size - pos;
      }
      if (boxSize < headerLen) return null;
      if (type === 'moov') {
        // 'mvhd' comes first inside 'moov', so the first 1 MB is plenty and keeps memory small.
        const len = Math.min(boxSize - headerLen, MP4_MOOV_READ_BYTES);
        const moov = Buffer.alloc(len);
        await fh.read(moov, 0, len, pos + headerLen);
        try {
          return mvhdDuration(moov);
        } catch {
          return null; // malformed box sizes: duration unknown, the upload itself is still fine
        }
      }
      pos += boxSize;
    }
    return null;
  } finally {
    await fh.close();
  }
}

function mvhdDuration(moov: Buffer): number | null {
  let p = 0;
  while (p + 8 <= moov.length) {
    const size = moov.readUInt32BE(p);
    const type = moov.subarray(p + 4, p + 8).toString('latin1');
    if (size < 8) return null;
    if (type === 'mvhd') {
      const version = moov[p + 8];
      const body = p + 12;
      if (version === 1) {
        const timescale = moov.readUInt32BE(body + 16);
        const duration = Number(moov.readBigUInt64BE(body + 20));
        return timescale ? Math.round(duration / timescale) : null;
      }
      const timescale = moov.readUInt32BE(body + 8);
      const duration = moov.readUInt32BE(body + 12);
      return timescale ? Math.round(duration / timescale) : null;
    }
    p += size;
  }
  return null;
}

/**
 * Best-effort PDF page count: counts page objects (`/Type /Page`, not `/Pages`). The viewer reads
 * the exact count; this is for the library list. Reads the file in 1 MB pieces so a large upload
 * never has to fit in memory.
 */
export async function pdfPageCount(path: string, chunkBytes = PDF_CHUNK_BYTES): Promise<number | null> {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const chunk = Buffer.alloc(chunkBytes);
    let carry = '';
    let count = 0;
    for (let pos = 0; pos < size; pos += chunkBytes) {
      const { bytesRead } = await fh.read(chunk, 0, chunkBytes, pos);
      const text = carry + chunk.subarray(0, bytesRead).toString('latin1');
      const last = pos + bytesRead >= size;
      // A match starting in the last PDF_OVERLAP characters is counted with the next piece,
      // which starts with them, so nothing is counted twice or split in half.
      const limit = last ? text.length : text.length - PDF_OVERLAP;
      for (const m of text.matchAll(PAGE_OBJECT)) if (m.index < limit) count++;
      carry = last ? '' : text.slice(-PDF_OVERLAP);
    }
    return count > 0 ? count : null;
  } finally {
    await fh.close();
  }
}

/**
 * A Homework hand-in file's type from its bytes (spec 7.2): PDF, PNG and JPEG by signature; Word, Excel
 * and PowerPoint by the parts inside the ZIP; any other ZIP as ZIP; text and CSV by name plus content
 * that is valid UTF-8 without NUL bytes. Anything else is refused.
 */
export async function sniffSubmission(head: Buffer, filename: string, path: string, size: number): Promise<SubmissionKind | null> {
  const kind = sniffKind(head, filename);
  if (kind === 'PDF' || kind === 'PNG' || kind === 'JPEG') return kind;
  if (kind === 'ZIP') {
    const names = await zipEntryNames(path);
    if (!names) return null;
    if (names.includes('[Content_Types].xml')) {
      if (names.includes('word/document.xml')) return 'DOCX';
      if (names.includes('xl/workbook.xml')) return 'XLSX';
      if (names.includes('ppt/presentation.xml')) return 'PPTX';
    }
    return 'ZIP';
  }
  if (kind !== null && kind !== 'MARKDOWN') return null;
  const text = /\.txt$/i.test(filename) ? 'TEXT' : /\.csv$/i.test(filename) ? 'CSV' : null;
  if (!text || size === 0) return null;
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(size);
    await fh.read(buf, 0, size, 0);
    return looksLikeText(buf) ? text : null;
  } finally {
    await fh.close();
  }
}
