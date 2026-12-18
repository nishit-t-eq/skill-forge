import type { ReportColumn, ReportRow } from '@skillforge/shared';
import ExcelJS from 'exceljs';
import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { csvField, csvLine, guardFormula, UTF8_BOM, writeCsv, writeXlsx } from './export-writers';

const columns: ReportColumn[] = [
  { key: 'n', label: 'Number', kind: 'number' },
  { key: 'name', label: 'Name', kind: 'text' },
  { key: 'due', label: 'Due date', kind: 'date' },
];

/** A writable that takes its time, with a small buffer, so the writer has to wait for it. */
function slowSink() {
  const chunks: Buffer[] = [];
  let lines = 0;
  const sink = new Writable({
    highWaterMark: 1024,
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk);
      for (const b of chunk) if (b === 0x0a) lines++;
      setImmediate(cb);
    },
  });
  return { sink, text: () => Buffer.concat(chunks).toString('utf8'), linesTaken: () => lines };
}

describe('CSV writer (RFC 4180, ADR-019)', () => {
  it('quotes commas, quotes and line breaks, and doubles quotes', () => {
    expect(csvField('plain')).toBe('plain');
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('two\nlines')).toBe('"two\nlines"');
    expect(csvField(null)).toBe('');
    expect(csvField(12.5)).toBe('12.5');
    expect(csvLine(['a', 1, null])).toBe('a,1,\r\n');
  });

  it('guards against spreadsheet formulas in text cells', () => {
    for (const bad of ['=SUM(A1)', '+1', '-1', '@cmd', '\tx', '\rx']) expect(guardFormula(bad)).toBe(`'${bad}`);
    expect(guardFormula('Safe = text')).toBe('Safe = text');
    expect(csvField('=HYPERLINK("http://x","y")')).toBe(`"'=HYPERLINK(""http://x"",""y"")"`);
    // Numbers are values, not text: a negative number stays a number.
    expect(csvField(-3)).toBe('-3');
  });

  it('streams 10,000 rows without reading ahead of the client', async () => {
    const total = 10_000;
    let produced = 0;
    let maxAhead = 0;
    const { sink, text, linesTaken } = slowSink();
    async function* rows(): AsyncIterable<ReportRow> {
      for (let i = 1; i <= total; i++) {
        produced++;
        // Rows read from the source but not yet taken by the client (the header is one line).
        maxAhead = Math.max(maxAhead, produced - Math.max(0, linesTaken() - 1));
        yield { n: i, name: i % 1000 === 0 ? `Name, with comma ${i}` : `Person ${i}`, due: '2026-12-18' };
      }
    }
    const count = await writeCsv(sink, columns, rows());
    await new Promise<void>((resolve) => sink.end(resolve));

    expect(count).toBe(total);
    const out = text();
    expect(out.startsWith(UTF8_BOM)).toBe(true);
    const lines = out.slice(1).split('\r\n');
    expect(lines[0]).toBe('Number,Name,Due date');
    expect(lines).toHaveLength(total + 2); // header, rows, and the empty string after the last CRLF
    expect(lines[1]).toBe('1,Person 1,2026-12-18');
    expect(lines[1000]).toBe('1000,"Name, with comma 1000",2026-12-18');
    expect(lines[total - 1]).toBe(`${total - 1},Person ${total - 1},2026-12-18`);
    expect(lines[total + 1]).toBe('');
    // The writer waits for the slow client: it holds at most a batch or two (16 KB each), never the file.
    expect(maxAhead).toBeLessThan(2000);
  });

  it('stops when the client goes away', async () => {
    const sink = new PassThrough();
    let produced = 0;
    async function* rows(): AsyncIterable<ReportRow> {
      for (let i = 0; i < 100_000; i++) {
        produced++;
        if (i === 10) sink.destroy();
        yield { n: i, name: 'x', due: null };
      }
    }
    await writeCsv(sink, columns, rows());
    expect(produced).toBeLessThan(100);
  });
});

describe('Excel writer (ADR-019)', () => {
  it('writes a Summary sheet and a data sheet with typed cells', async () => {
    const sink = new PassThrough();
    const parts: Buffer[] = [];
    sink.on('data', (c: Buffer) => parts.push(c));
    async function* rows(): AsyncIterable<ReportRow> {
      yield { n: 1, name: '=1+1', due: '2026-12-18' };
      yield { n: 2, name: 'Plain', due: null };
    }
    const count = await writeXlsx(
      sink,
      { title: 'Employee progress', generatedAt: new Date('2026-12-18T10:00:00Z'), generatedBy: 'lnd@skillforge.test', rowCount: 2, filters: [{ label: 'Status', value: 'Overdue' }], help: ['One row per course.'] },
      columns,
      rows(),
    );
    expect(count).toBe(2);
    const book = new ExcelJS.Workbook();
    await book.xlsx.load(Buffer.concat(parts) as unknown as ArrayBuffer);
    expect(book.worksheets.map((w) => w.name)).toEqual(['Summary', 'Employee progress']);
    const summary = book.getWorksheet('Summary')!;
    expect(summary.getRow(1).values).toEqual([undefined, 'Report', 'Employee progress']);
    expect(summary.getRow(4).values).toEqual([undefined, 'Rows', 2]);
    const data = book.getWorksheet('Employee progress')!;
    expect(data.getRow(1).values).toEqual([undefined, 'Number', 'Name', 'Due date']);
    expect(data.getRow(2).getCell(1).value).toBe(1);
    expect(data.getRow(2).getCell(2).value).toBe("'=1+1");
    expect(data.getRow(2).getCell(3).value).toEqual(new Date('2026-12-18T00:00:00Z'));
    expect(data.rowCount).toBe(3);
  });
});
