import type { Response } from 'supertest';
import { inflateSync } from 'node:zlib';

/** UTF-16BE hex, as ToUnicode maps and /ActualText hold it. */
const utf16 = (hex: string) => Buffer.from(hex, 'hex').swap16().toString('utf16le');

/**
 * The text of a PDF drawn by the app, one line per drawn stretch, read back the way a PDF reader does: glyph
 * numbers through each embedded font's ToUnicode map, and /ActualText for shaped scripts. Only what pdfkit writes.
 */
export function readPdf(pdf: Buffer): { text: string; fonts: string[]; pages: number } {
  const raw = pdf.toString('latin1');
  const objects = new Map<string, string>();
  for (const m of raw.matchAll(/(?:^|\n)(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) {
    const [, id, body] = m as unknown as [string, string, string];
    const stream = /stream\n([\s\S]*?)\nendstream/.exec(body)?.[1];
    objects.set(id, stream && body.includes('/FlateDecode') && !body.includes('/Length1') ? `${body.slice(0, body.indexOf('stream\n'))}\n${inflate(stream)}` : body);
  }
  const maps = new Map<string, Map<number, string>>();
  for (const body of objects.values()) {
    const cmapId = /\/ToUnicode (\d+) 0 R/.exec(body)?.[1];
    if (!cmapId) continue;
    const map = new Map<number, string>();
    const cmap = objects.get(cmapId) ?? '';
    for (const m of cmap.matchAll(/<([0-9a-f]+)> <([0-9a-f]+)> \[([^\]]*)\]/gi)) {
      let code = parseInt(m[1]!, 16);
      for (const v of m[3]!.matchAll(/<([0-9a-f ]*)>/gi)) map.set(code++, utf16(v[1]!.replace(/ /g, '')));
    }
    maps.set([...objects].find(([, b]) => b === body)![0], map);
  }
  const fontIds = new Map<string, string>();
  for (const body of objects.values()) for (const m of body.matchAll(/\/(F\d+) (\d+) 0 R/g)) fontIds.set(m[1]!, m[2]!);

  const lines: string[] = [];
  for (const body of objects.values()) {
    if (!/\nBT\n/.test(body)) continue;
    let actual: string | null = null;
    for (const m of body.matchAll(/\/ActualText (?:<([0-9a-f]+)>|\(((?:\\[\s\S]|[^\\)])*)\))|(EMC)|BT\n([\s\S]*?)\nET/gi)) {
      if (m[1] !== undefined) actual = utf16(m[1].replace(/^feff/i, ''));
      else if (m[2] !== undefined) actual = literal(m[2]);
      else if (m[3]) actual = null;
      else if (actual !== null) lines.push(actual);
      else {
        const map = maps.get(fontIds.get(/\/(F\d+) /.exec(m[4]!)?.[1] ?? '') ?? '');
        const hex = [...m[4]!.matchAll(/<([0-9a-f]+)>/gi)].map((h) => h[1]!).join('');
        lines.push(map ? (hex.match(/.{4}/g) ?? []).map((g) => map.get(parseInt(g, 16)) ?? '').join('') : Buffer.from(hex, 'hex').toString('latin1'));
      }
    }
  }
  return {
    text: lines.join('\n'),
    fonts: [...new Set([...raw.matchAll(/\/BaseFont \/(\S+)/g)].map((m) => m[1]!.replace(/^[A-Z]{6}\+/, '')))].sort(),
    pages: (raw.match(/\/Type \/Page[^s]/g) ?? []).length,
  };
}

function inflate(stream: string): string {
  return inflateSync(Buffer.from(stream, 'latin1')).toString('latin1');
}

/** A PDF string in brackets: UTF-16BE after a byte order mark, with \-escapes. */
function literal(value: string): string {
  const named: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
  const bytes = value.replace(/\\([\s\S])/g, (_, c: string) => named[c] ?? c);
  return bytes.startsWith('\xfe\xff') ? utf16(Buffer.from(bytes.slice(2), 'latin1').toString('hex')) : bytes;
}

/** supertest parser that keeps the response body as bytes: `.buffer(true).parse(binary)`. */
export function binary(res: Response, cb: (err: Error | null, body: Buffer) => void): void {
  const parts: Buffer[] = [];
  res.on('data', (c: Buffer) => parts.push(c));
  res.on('end', () => cb(null, Buffer.concat(parts)));
}
