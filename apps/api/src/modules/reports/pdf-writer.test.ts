import type { ReportColumn, ReportRow } from '@skillforge/shared';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { readPdf } from '../../test/read-pdf';
import { writePdf } from './pdf-writer';

const COLUMNS: ReportColumn[] = [
  { key: 'person', label: 'Employee', kind: 'text' },
  { key: 'course', label: 'Course', kind: 'text' },
  { key: 'score', label: 'Best score %', kind: 'percent' },
];

async function report(rows: ReportRow[]): Promise<Buffer> {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  const summary = { title: 'Employee progress', generatedAt: new Date('2026-12-28T06:00:00Z'), generatedBy: 'મીરા શાહ (meera@example.com)', rowCount: rows.length, filters: [], help: [] };
  await writePdf(
    out,
    summary,
    COLUMNS,
    (async function* () {
      yield* rows;
    })(),
  );
  out.end();
  return Buffer.concat(chunks);
}

describe('report PDFs', () => {
  it('prints names in Hindi, Gujarati, Polish, Russian and Greek (TD-RC2)', async () => {
    const people = ['प्रिया शर्मा', 'ક્ષમા પટેલ', 'Łukasz Żółć', 'Дмитрий Орлов', 'Γιώργος Παππάς'];
    const read = readPdf(await report(people.map((person) => ({ person, course: 'सुरक्षा', score: 80 }))));
    const lines = read.text.split('\n');
    for (const name of people) expect(lines).toContain(name);
    expect(lines).toContain('મીરા શાહ ');
    expect(read.text).not.toContain('?');
  });

  it('stays small and quick at the row limit', async () => {
    const rows = Array.from({ length: 5_000 }, (_, i) => ({ person: `प्रिया शर्मा ${i % 200}`, course: `Course ${i}`, score: i % 101 }));
    const before = Date.now();
    const pdf = await report(rows);
    // About 0.6 MB in 1 second on a laptop; the wide margin is for busy build machines.
    expect(pdf.length).toBeLessThan(1_500_000);
    expect(Date.now() - before).toBeLessThan(20_000);
  });
});
