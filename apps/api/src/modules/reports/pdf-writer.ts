import { pdfLayout, roundHours, type ReportCell, type ReportColumn, type ReportRow } from '@skillforge/shared';
import type { Writable } from 'node:stream';
import PDFDocument from 'pdfkit';
import { PDF_FONTS } from '../certificates/exporters';
import { drained, type WorkbookSummary } from './export-writers';

/**
 * Report files as PDF (ADR-028), drawn with pdfkit like the certificates. A4, landscape when the table has
 * more than six columns. The first page starts with the report title, when and by whom it was run, the
 * filters and the row count; every page repeats the table's header row and ends with "SkillForge" and the
 * page number. Rows have a fixed height of up to two lines (longer text is shortened with "…"), so pages
 * hold a known number of rows. Each finished page is written to the response straight away.
 */

const MARGIN = 36;
/** Height of the report header on the first page. */
const HEADER_H = 100;
/** Space kept free at the bottom of each page for the footer. */
const FOOTER_H = 44;
const FONT_SIZE = 7.5;
const LINE_GAP = 1.5;
const PAD = 3;
/** Header row and data rows: two lines of text plus padding. */
const ROW_H = 28;
/** Text longer than this is cut before it is measured (audit details can be long). */
const MAX_CELL_CHARS = 300;

const INK = '#0f172a';
const MUTED = '#475569';
const RULE = '#cbd5e1';
const HEAD_FILL = '#e2e8f0';
const STRIPE = '#f8fafc';

const A4 = { short: 595.28, long: 841.89 };
const NUMERIC: ReadonlySet<ReportColumn['kind']> = new Set(['number', 'hours', 'percent']);

function pageSize(landscape: boolean) {
  return landscape ? { w: A4.long, h: A4.short } : { w: A4.short, h: A4.long };
}

/** Rows on the first page and on each later page. */
export function pdfRowsPerPage(landscape: boolean): { first: number; other: number } {
  const { h } = pageSize(landscape);
  const bottom = h - FOOTER_H;
  return {
    first: Math.floor((bottom - (MARGIN + HEADER_H + ROW_H)) / ROW_H),
    other: Math.floor((bottom - (MARGIN + ROW_H)) / ROW_H),
  };
}

/** Pages a PDF of `rows` rows has (at least one, which then says there are no rows). */
export function pdfPageCount(rows: number, landscape: boolean): number {
  const { first, other } = pdfRowsPerPage(landscape);
  return rows <= first ? 1 : 1 + Math.ceil((rows - first) / other);
}

/** Characters beyond Latin-1 that the standard fonts' encoding (Windows-1252) still has. */
const WIN_ANSI_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');

/** Text the standard fonts can draw: line breaks become spaces, other characters they lack become "?". */
export function pdfSafe(text: string): string {
  let out = '';
  for (const ch of text.length > MAX_CELL_CHARS ? `${text.slice(0, MAX_CELL_CHARS)}…` : text) {
    const code = ch.codePointAt(0)!;
    if (ch === '\n' || ch === '\r' || ch === '\t') out += ' ';
    else if (code < 0x20 || (code >= 0x7f && code < 0xa0)) continue;
    else if (code <= 0xff || WIN_ANSI_EXTRA.has(ch)) out += ch;
    else out += '?';
  }
  return out;
}

/** A cell as the PDF shows it: hours as "4h", percentages with "%", times as `YYYY-MM-DD HH:MM` UTC. */
export function pdfCell(column: ReportColumn, value: ReportCell): string {
  if (value === null || value === undefined || value === '') return '';
  if (typeof value === 'number') {
    if (column.kind === 'hours') return `${roundHours(value)}h`;
    if (column.kind === 'percent') return `${value}%`;
    return String(value);
  }
  if (column.kind === 'datetime' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString().slice(0, 16).replace('T', ' ');
  return pdfSafe(value);
}

/** Column widths from the kind and, for text, the length of the label and the first rows. */
function columnWidths(columns: readonly ReportColumn[], sample: readonly ReportRow[], width: number): number[] {
  const weights = columns.map((c) => {
    if (NUMERIC.has(c.kind)) return 1;
    if (c.kind === 'date') return 1.3;
    if (c.kind === 'datetime') return 1.7;
    const lengths = sample.map((r) => pdfCell(c, r[c.key] ?? null).length);
    const typical = lengths.length ? lengths.reduce((s, n) => s + n, 0) / lengths.length : 0;
    return Math.min(4, Math.max(1.4, c.label.length / 9, typical / 10));
  });
  const total = weights.reduce((s, x) => s + x, 0);
  return weights.map((x) => (x / total) * width);
}

export interface PdfResult {
  rows: number;
  pages: number;
}

/**
 * Writes the report as a PDF to `out`, which stays open (the caller ends it). Waits whenever `out` is
 * full, so rows are read only as fast as the client takes the pages.
 */
export async function writePdf(out: Writable, summary: WorkbookSummary, allColumns: readonly ReportColumn[], rows: AsyncIterable<ReportRow>): Promise<PdfResult> {
  const layout = pdfLayout(allColumns);
  const { columns, landscape } = layout;
  const { w, h } = pageSize(landscape);
  const doc = new PDFDocument({
    size: 'A4',
    layout: landscape ? 'landscape' : 'portrait',
    // No bottom margin: pages are added here, never by pdfkit when text nears the footer.
    margins: { top: MARGIN, left: MARGIN, right: MARGIN, bottom: 0 },
    autoFirstPage: true,
    info: { Title: summary.title, Author: 'SkillForge', Subject: `${summary.title} report`, CreationDate: summary.generatedAt },
  });
  const ended = new Promise<void>((resolve, reject) => {
    doc.on('end', resolve);
    doc.on('error', reject);
  });
  // Handled below with await; this keeps an early error from becoming an unhandled rejection.
  ended.catch(() => undefined);
  doc.pipe(out, { end: false });

  const tableW = w - 2 * MARGIN;
  const bottom = h - FOOTER_H;
  let page = 1;
  let y = MARGIN;
  let widths: number[] = [];

  const footer = () => {
    doc.font(PDF_FONTS.regular).fontSize(8).fillColor(MUTED);
    doc.text('SkillForge', MARGIN, h - 28, { width: tableW / 2, lineBreak: false });
    doc.text(`Page ${page}`, MARGIN + tableW / 2, h - 28, { width: tableW / 2, align: 'right', lineBreak: false });
  };

  const cellText = (text: string, x: number, top: number, width: number, align: 'left' | 'right', bold: boolean) => {
    doc
      .font(bold ? PDF_FONTS.bold : PDF_FONTS.regular)
      .fontSize(FONT_SIZE)
      .fillColor(INK)
      .text(text, x + PAD, top + PAD, { width: width - 2 * PAD, height: ROW_H - 2 * PAD, ellipsis: true, lineGap: LINE_GAP, align });
  };

  const headerRow = () => {
    doc.rect(MARGIN, y, tableW, ROW_H).fill(HEAD_FILL);
    let x = MARGIN;
    columns.forEach((c, i) => {
      cellText(pdfSafe(c.label), x, y, widths[i]!, NUMERIC.has(c.kind) ? 'right' : 'left', true);
      x += widths[i]!;
    });
    y += ROW_H;
  };

  const dataRow = (row: ReportRow, n: number) => {
    if (n % 2 === 1) doc.rect(MARGIN, y, tableW, ROW_H).fill(STRIPE);
    doc
      .moveTo(MARGIN, y + ROW_H)
      .lineTo(MARGIN + tableW, y + ROW_H)
      .lineWidth(0.4)
      .strokeColor(RULE)
      .stroke();
    let x = MARGIN;
    columns.forEach((c, i) => {
      cellText(pdfCell(c, row[c.key] ?? null), x, y, widths[i]!, NUMERIC.has(c.kind) ? 'right' : 'left', false);
      x += widths[i]!;
    });
    y += ROW_H;
  };

  // ---- First page: the report header ----
  const filters = summary.filters.length ? summary.filters.map((f) => `${f.label}: ${f.value}`).join('  ·  ') : 'None';
  doc.font(PDF_FONTS.bold).fontSize(15).fillColor(INK).text(pdfSafe(summary.title), MARGIN, MARGIN, { width: tableW, lineBreak: false, ellipsis: true });
  const ran = summary.generatedAt.toISOString().slice(0, 16).replace('T', ' ');
  const rowsText = `${summary.rowCount.toLocaleString('en-US')} row${summary.rowCount === 1 ? '' : 's'}`;
  doc
    .font(PDF_FONTS.regular)
    .fontSize(8.5)
    .fillColor(MUTED)
    .text(pdfSafe(`Run ${ran} UTC by ${summary.generatedBy}  ·  ${rowsText}`), MARGIN, MARGIN + 24, { width: tableW, height: 12, ellipsis: true });
  doc.text(pdfSafe(`Filters: ${filters}`), MARGIN, MARGIN + 38, { width: tableW, height: 34, ellipsis: true });
  if (layout.omitted > 0) {
    doc
      .font(PDF_FONTS.bold)
      .text(`This PDF shows ${columns.length} of ${allColumns.length} columns. The full set is in the CSV and Excel files.`, MARGIN, MARGIN + 74, {
        width: tableW,
        height: 12,
        ellipsis: true,
      });
  }
  y = MARGIN + HEADER_H;

  // ---- Table ----
  const sample: ReportRow[] = [];
  const iterator = rows[Symbol.asyncIterator]();
  const firstRows = pdfRowsPerPage(landscape).first;
  let done = false;
  while (sample.length < firstRows) {
    const next = await iterator.next();
    if (next.done) {
      done = true;
      break;
    }
    sample.push(next.value);
  }
  widths = columnWidths(columns, sample, tableW);
  headerRow();

  let count = 0;
  const draw = async (row: ReportRow) => {
    if (y + ROW_H > bottom) {
      footer();
      doc.addPage();
      page++;
      y = MARGIN;
      headerRow();
      // The finished page is now in the response's buffer: wait until the client has taken it.
      if (out.writableNeedDrain) await drained(out);
    }
    dataRow(row, count);
    count++;
  };
  try {
    for (const row of sample) await draw(row);
    while (!done && !out.destroyed) {
      const next = await iterator.next();
      if (next.done) break;
      await draw(next.value);
    }
  } finally {
    // Stops a database stream that was not read to the end (the client went away).
    if (out.destroyed) await iterator.return?.();
  }
  if (count === 0) {
    doc.font(PDF_FONTS.regular).fontSize(9).fillColor(MUTED).text('No rows match these filters.', MARGIN, y + 8, { width: tableW });
  }
  footer();
  if (out.destroyed) {
    // The client went away: nothing reads the document any more, so let it drain to nowhere and finish.
    doc.unpipe(out);
    doc.resume();
  }
  doc.end();
  await ended;
  return { rows: count, pages: page };
}
