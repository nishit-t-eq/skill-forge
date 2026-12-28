import type { Response } from 'express';
import PDFDocument from 'pdfkit';
import { PDF_OPTIONS } from './pdf-fonts';
import { PdfText, type TextStyle } from './pdf-text';

const MARGIN = 40;
const FOOTER_H = 40;
const PAD = 4;
const INK = '#0f172a';
const MUTED = '#475569';
const RULE = '#cbd5e1';
const HEAD_FILL = '#e2e8f0';
const BODY = 9;
const NOTE = 7.5;
/** Lines a table cell may take before it is cut with "…". */
const MAX_LINES = 5;

export interface SheetColumn {
  label: string;
  /** Share of the page width. */
  width: number;
  align?: 'left' | 'right';
}

/** Text in a table cell, with an optional smaller line under it. */
export type SheetCell = string | { text: string; note?: string };

export interface SheetOptions {
  title: string;
  /** Small lines under the title. */
  about: string[];
  /** Printed at the bottom of every page, next to "Page 1 of 2". */
  footer: string;
  landscape?: boolean;
  createdAt: Date;
}

/**
 * A short A4 document about one person (transcript, attempt summary): title, facts, paragraphs and tables,
 * with page breaks. Held in memory until finished, so every page can say "Page 1 of 2"; long reports use
 * `writePdf`, which streams.
 */
export class PdfSheet {
  private readonly doc: PDFKit.PDFDocument;
  private readonly text: PdfText;
  private readonly chunks: Buffer[] = [];
  private readonly ended: Promise<void>;
  private readonly width: number;
  private readonly bottom: number;
  private y = MARGIN;

  constructor(private readonly options: SheetOptions) {
    this.doc = new PDFDocument({
      ...PDF_OPTIONS,
      size: 'A4',
      layout: options.landscape ? 'landscape' : 'portrait',
      margin: 0,
      bufferPages: true,
      info: { Title: options.title, Author: 'SkillForge', CreationDate: options.createdAt },
    });
    this.doc.on('data', (chunk: Buffer) => this.chunks.push(chunk));
    this.ended = new Promise((resolve, reject) => {
      this.doc.on('end', resolve);
      this.doc.on('error', reject);
    });
    this.text = new PdfText(this.doc);
    this.width = this.doc.page.width - 2 * MARGIN;
    this.bottom = this.doc.page.height - FOOTER_H;
    this.write(options.title, { size: 18, bold: true });
    for (const line of options.about) this.write(line, { size: 9 }, MUTED);
    this.y += 8;
  }

  heading(text: string): void {
    // Not alone at the foot of a page.
    this.room(PdfText.height(12) + 50);
    this.y += 8;
    this.write(text, { size: 12, bold: true });
    this.y += 4;
  }

  paragraph(text: string): void {
    // Line by line where the author broke lines, so a long text can run over pages.
    for (const line of text.split(/\r?\n/)) {
      if (line.trim() === '') this.y += 5;
      else this.write(line, { size: BODY });
    }
    this.y += 4;
  }

  note(text: string): void {
    this.write(text, { size: 8 }, MUTED);
    this.y += 4;
  }

  /** Name and value pairs, one per line. */
  facts(facts: readonly (readonly [string, string])[]): void {
    const labelW = 130;
    for (const [label, value] of facts) {
      const box = { size: BODY, width: this.width - labelW };
      this.room(PdfText.height(BODY, this.text.countLines(value, box)) + 3);
      this.text.draw(label, MARGIN, this.y, { size: BODY, color: MUTED, width: labelW - PAD });
      this.y += Math.max(PdfText.height(BODY), this.text.draw(value, MARGIN + labelW, this.y, { ...box, color: INK })) + 3;
    }
    this.y += 4;
  }

  /** A table; its header row is repeated on every page and a row is never split. */
  table(columns: readonly SheetColumn[], rows: readonly (readonly SheetCell[])[]): void {
    const total = columns.reduce((s, c) => s + c.width, 0);
    const widths = columns.map((c) => (c.width / total) * this.width);
    const cells = (row: readonly SheetCell[]) => row.map((c) => (typeof c === 'string' ? { text: c } : c)) as { text: string; note?: string }[];
    const heightOf = (row: readonly SheetCell[], bold = false) =>
      2 * PAD +
      Math.max(
        ...cells(row).map((c, i) => {
          const width = widths[i]! - 2 * PAD;
          const lines = this.text.countLines(c.text, { size: BODY, bold, width, maxLines: MAX_LINES });
          const notes = c.note ? this.text.countLines(c.note, { size: NOTE, width, maxLines: MAX_LINES }) : 0;
          return PdfText.height(BODY, lines) + PdfText.height(NOTE, notes);
        }),
      );
    const draw = (row: readonly SheetCell[], height: number, bold = false) => {
      let x = MARGIN;
      cells(row).forEach((c, i) => {
        const box = { width: widths[i]! - 2 * PAD, align: columns[i]!.align ?? 'left', maxLines: MAX_LINES } as const;
        const used = this.text.draw(c.text, x + PAD, this.y + PAD, { ...box, size: BODY, bold, color: INK });
        if (c.note) this.text.draw(c.note, x + PAD, this.y + PAD + used, { ...box, size: NOTE, color: MUTED });
        x += widths[i]!;
      });
      this.y += height;
    };
    const labels = columns.map((c) => c.label);
    const headH = heightOf(labels, true);
    const header = () => {
      this.doc.rect(MARGIN, this.y, this.width, headH).fill(HEAD_FILL);
      draw(labels, headH, true);
    };
    this.room(headH + (rows[0] ? heightOf(rows[0]) : 0));
    header();
    for (const row of rows) {
      const height = heightOf(row);
      if (this.room(height)) header();
      draw(row, height);
      this.doc
        .moveTo(MARGIN, this.y)
        .lineTo(MARGIN + this.width, this.y)
        .lineWidth(0.4)
        .strokeColor(RULE)
        .stroke();
    }
    this.y += 8;
  }

  async finish(): Promise<Buffer> {
    const { count } = this.doc.bufferedPageRange();
    for (let i = 0; i < count; i++) {
      this.doc.switchToPage(i);
      const at = this.doc.page.height - 28;
      this.text.draw(this.options.footer, MARGIN, at, { size: 8, color: MUTED, width: this.width - 90, maxLines: 1 });
      this.text.draw(`Page ${i + 1} of ${count}`, MARGIN + this.width - 80, at, { size: 8, color: MUTED, width: 80, align: 'right' });
    }
    this.doc.end();
    await this.ended;
    return Buffer.concat(this.chunks);
  }

  /** Starts a new page when `height` does not fit; true when it did. */
  private room(height: number): boolean {
    if (this.y + height <= this.bottom || this.y === MARGIN) return false;
    this.doc.addPage();
    this.y = MARGIN;
    return true;
  }

  private write(text: string, style: TextStyle, color = INK): void {
    const box = { ...style, width: this.width };
    this.room(PdfText.height(style.size, this.text.countLines(text, box)));
    this.y += this.text.draw(text, MARGIN, this.y, { ...box, color });
  }
}

export interface PdfFile {
  buffer: Buffer;
  filename: string;
}

/** Part of a file name from a title or a name: plain letters and digits, or the fallback when none are left. */
export const fileNamePart = (text: string, fallback: string): string =>
  text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
    .slice(0, 60) || fallback;

/** Sends a PDF as a private download. */
export function sendPdf(res: Response, file: PdfFile): void {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Length', String(file.buffer.length));
  res.end(file.buffer);
}

/** "28 Dec 2026" for a stored moment, or for a calendar date (`YYYY-MM-DD`), which has no time zone. */
export function pdfDate(value: Date | string | null, timeZone: string): string {
  if (!value) return '';
  const calendar = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: calendar ? 'UTC' : timeZone }).format(new Date(value));
}

/** "28 Dec 2026, 14:05" in the company time zone. */
export function pdfDateTime(value: Date | string | null, timeZone: string): string {
  if (!value) return '';
  const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone }).format(new Date(value));
  return `${pdfDate(new Date(value), timeZone)}, ${time}`;
}
